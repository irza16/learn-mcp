import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigration from "../migrations/0001_auth.sql?raw";
import { createWorkerAuth } from "../src/auth";
import { AUTH_ISSUER_URL, AUTH_ORIGIN, MCP_RESOURCE_URL } from "../src/auth-urls";
import { tenantKey } from "../src/tenant";

const TEST_AUTH_SECRET = "test-only-secret-with-at-least-32-characters";
const SHARED_SAMPLE_ORG = "org-shared-sample";
const ENTERPRISE_SAMPLE_ORG = "org-enterprise-sample";

const hasLiveEnterpriseDatabase =
  (env as unknown as { ENTERPRISE_DB_CONFIGURED?: boolean })
    .ENTERPRISE_DB_CONFIGURED === true;

type ToolCallResult = {
  result?: {
    content?: { text?: string }[];
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    tools?: {
      name: string;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
      };
    }[];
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
        azp: "company-settings-test",
        scope: "mcp:tools",
        iat: now,
        exp: now + 3600,
      },
    },
  });
  return result.token;
}

async function ensureOrg(orgId: string, name = `Company ${orgId}`) {
  await env.AUTH_DB.prepare(
    'INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, CURRENT_TIMESTAMP)',
  ).bind(orgId, name, `slug-${orgId}`).run();
}

async function addUserAndMember(
  orgId: string,
  role: "member" | "admin" | "owner",
  email = `user-${crypto.randomUUID()}@example.test`,
) {
  const userId = `u-${crypto.randomUUID()}`;
  await ensureOrg(orgId);
  await env.AUTH_DB.prepare(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
  ).bind(userId, `User ${userId}`, email).run();
  await env.AUTH_DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)',
  ).bind(`m-${crypto.randomUUID()}`, orgId, userId, role).run();
  return { userId, email };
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

async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
  token: string,
): Promise<ToolCallResult> {
  const response = await postMcp("tools/call", { name, arguments: args }, token);
  expect(response.status, await response.clone().text()).toBe(200);
  const text = await response.text();
  const data = text.split(/\r?\n/).find((line) => line.startsWith("data: "));
  return JSON.parse(data === undefined ? text : data.slice("data: ".length)) as ToolCallResult;
}

async function signUpAndGetCookie(email: string, password: string, verified: boolean) {
  const signUpRes = await exports.default!.fetch(
    new Request(`${AUTH_ORIGIN}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Invitee", email, password }),
    }),
  );
  expect(signUpRes.status, await signUpRes.clone().text()).toBe(200);
  const setCookie = signUpRes.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  const cookie = setCookie!.split(";")[0];

  await env.AUTH_DB.prepare(
    'UPDATE "user" SET "emailVerified" = ? WHERE "email" = ?',
  ).bind(verified ? 1 : 0, email.toLowerCase()).run();

  return cookie;
}

beforeAll(async () => {
  const existing = await env.AUTH_DB
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'member'")
    .first();
  if (existing === null) {
    await env.AUTH_DB.exec(authMigration);
  }
});

describe("company settings, companies, and member management tools", () => {
  it("sets the right MCP annotations on the new tools", async () => {
    const { userId } = await addUserAndMember(SHARED_SAMPLE_ORG, "admin");
    const token = await createAccessToken(userId, SHARED_SAMPLE_ORG);
    const res = await postMcp("tools/list", {}, token);
    const text = await res.text();
    const data = text.split(/\r?\n/).find((line) => line.startsWith("data: "));
    const body = JSON.parse(data === undefined ? text : data.slice("data: ".length)) as ToolCallResult;
    const byName = new Map((body.result?.tools ?? []).map((t) => [t.name, t.annotations]));

    expect(byName.get("list_my_companies")).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get("get_company_settings")).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get("update_company_settings")).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get("invite_member")).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get("remove_member")).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("lists the user's companies and tells them to reconnect to switch", async () => {
    const secondOrg = `second-org-${crypto.randomUUID()}`;
    const { userId } = await addUserAndMember(SHARED_SAMPLE_ORG, "member");
    await ensureOrg(secondOrg, "Second Company");
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)',
    ).bind(`m-${crypto.randomUUID()}`, secondOrg, userId, "admin").run();

    const token = await createAccessToken(userId, SHARED_SAMPLE_ORG);
    const res = await callMcpTool("list_my_companies", {}, token);
    expect(res.result?.isError).not.toBe(true);
    const companies = res.result?.structuredContent?.companies as {
      slug: string;
      role: string;
      active: boolean;
    }[];
    expect(companies).toHaveLength(2);
    expect(companies.find((c) => c.slug === `slug-${SHARED_SAMPLE_ORG}`)?.active).toBe(true);
    expect(companies.find((c) => c.slug === `slug-${secondOrg}`)?.active).toBe(false);
    expect(String(res.result?.structuredContent?.note)).toMatch(/reconnect/i);
  });

  it("refuses member on update_company_settings, allows admin, and clears KV cache on update", async () => {
    const { userId: memberId } = await addUserAndMember(SHARED_SAMPLE_ORG, "member");
    const { userId: adminId } = await addUserAndMember(SHARED_SAMPLE_ORG, "admin");
    const memberToken = await createAccessToken(memberId, SHARED_SAMPLE_ORG);
    const adminToken = await createAccessToken(adminId, SHARED_SAMPLE_ORG);

    const cacheKey = tenantKey({ orgId: SHARED_SAMPLE_ORG }, "settings");
    await env.SETTINGS_KV.delete(cacheKey);

    // Member can read settings (populates KV cache).
    const firstRead = await callMcpTool("get_company_settings", {}, memberToken);
    expect(firstRead.result?.isError).not.toBe(true);
    expect(firstRead.result?.structuredContent?.cached).toBe(false);
    expect(await env.SETTINGS_KV.get(cacheKey)).not.toBeNull();

    const secondRead = await callMcpTool("get_company_settings", {}, memberToken);
    expect(secondRead.result?.structuredContent?.cached).toBe(true);

    // Member is refused on update_company_settings.
    const memberUpdate = await callMcpTool(
      "update_company_settings",
      { currency: "EUR", fiscal_year_start: 4, sales_threshold: 25000 },
      memberToken,
    );
    expect(memberUpdate.result?.isError).toBe(true);
    expect(memberUpdate.result?.content?.[0]?.text).toContain("Forbidden (403)");

    // Admin updates settings -> KV cache is cleared.
    const adminUpdate = await callMcpTool(
      "update_company_settings",
      { currency: "GBP", fiscal_year_start: 4, sales_threshold: 25000 },
      adminToken,
    );
    expect(adminUpdate.result?.isError).not.toBe(true);
    expect(adminUpdate.result?.structuredContent).toEqual({
      currency: "GBP",
      fiscal_year_start: 4,
      sales_threshold: "25000.00",
    });
    expect(await env.SETTINGS_KV.get(cacheKey)).toBeNull();

    // Next read fetches fresh values from Neon and re-caches.
    const afterUpdate = await callMcpTool("get_company_settings", {}, memberToken);
    expect(afterUpdate.result?.structuredContent).toEqual({
      currency: "GBP",
      fiscal_year_start: 4,
      sales_threshold: "25000.00",
      cached: false,
    });
  });

  it("refuses member on invite_member and remove_member, lets admin invite/accept with verified email, and revokes removed member immediately", async () => {
    const { userId: adminId } = await addUserAndMember(SHARED_SAMPLE_ORG, "admin");
    const { userId: memberId, email: memberEmail } = await addUserAndMember(
      SHARED_SAMPLE_ORG,
      "member",
    );
    const adminToken = await createAccessToken(adminId, SHARED_SAMPLE_ORG);
    const memberToken = await createAccessToken(memberId, SHARED_SAMPLE_ORG);

    // Member refused on invite_member and remove_member.
    const memberInvite = await callMcpTool(
      "invite_member",
      { email: "someone@example.test", role: "member" },
      memberToken,
    );
    expect(memberInvite.result?.isError).toBe(true);
    expect(memberInvite.result?.content?.[0]?.text).toContain("Forbidden (403)");

    const memberRemove = await callMcpTool(
      "remove_member",
      { email: memberEmail },
      memberToken,
    );
    expect(memberRemove.result?.isError).toBe(true);
    expect(memberRemove.result?.content?.[0]?.text).toContain("Forbidden (403)");

    // Admin invites a new user.
    const inviteeEmail = `invitee-${crypto.randomUUID()}@example.test`;
    const inviteRes = await callMcpTool(
      "invite_member",
      { email: inviteeEmail, role: "member" },
      adminToken,
    );
    expect(inviteRes.result?.isError).not.toBe(true);
    const invitationId = inviteRes.result?.structuredContent?.invitation_id as string;
    expect(typeof invitationId).toBe("string");

    // Unverified user with matching email cannot accept.
    const unverifiedCookie = await signUpAndGetCookie(inviteeEmail, "StrongPass123!", false);
    const unverifiedAccept = await exports.default!.fetch(
      new Request(`${AUTH_ORIGIN}/invitations/${invitationId}`, {
        method: "POST",
        headers: { cookie: unverifiedCookie },
      }),
    );
    expect(unverifiedAccept.status).toBe(403);

    // Verified user with wrong email cannot accept.
    const wrongCookie = await signUpAndGetCookie(
      `wrong-${crypto.randomUUID()}@example.test`,
      "StrongPass123!",
      true,
    );
    const wrongAccept = await exports.default!.fetch(
      new Request(`${AUTH_ORIGIN}/invitations/${invitationId}`, {
        method: "POST",
        headers: { cookie: wrongCookie },
      }),
    );
    expect(wrongAccept.status).toBe(403);

    // Verified user with matching email accepts and becomes a member.
    await env.AUTH_DB.prepare(
      'UPDATE "user" SET "emailVerified" = 1 WHERE "email" = ?',
    ).bind(inviteeEmail.toLowerCase()).run();
    const okAccept = await exports.default!.fetch(
      new Request(`${AUTH_ORIGIN}/invitations/${invitationId}`, {
        method: "POST",
        headers: { cookie: unverifiedCookie },
      }),
    );
    expect(okAccept.status).toBe(200);

    // Admin removes memberEmail -> their existing token is refused with 403 on the next call.
    const removeRes = await callMcpTool("remove_member", { email: memberEmail }, adminToken);
    expect(removeRes.result?.isError).not.toBe(true);

    const afterRemoval = await postMcp(
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      memberToken,
    );
    expect(afterRemoval.status).toBe(403);
  });

  it.skipIf(!hasLiveEnterpriseDatabase)(
    "isolates company settings between the shared and enterprise companies",
    async () => {
      const { userId: sharedAdmin } = await addUserAndMember(SHARED_SAMPLE_ORG, "admin");
      const { userId: entAdmin } = await addUserAndMember(ENTERPRISE_SAMPLE_ORG, "admin");
      const sharedToken = await createAccessToken(sharedAdmin, SHARED_SAMPLE_ORG);
      const entToken = await createAccessToken(entAdmin, ENTERPRISE_SAMPLE_ORG);

      await callMcpTool(
        "update_company_settings",
        { currency: "USD", fiscal_year_start: 1, sales_threshold: 12000 },
        sharedToken,
      );
      await callMcpTool(
        "update_company_settings",
        { currency: "EUR", fiscal_year_start: 7, sales_threshold: 95000 },
        entToken,
      );

      const sharedSettings = await callMcpTool("get_company_settings", {}, sharedToken);
      const entSettings = await callMcpTool("get_company_settings", {}, entToken);

      expect(sharedSettings.result?.structuredContent).toMatchObject({
        currency: "USD",
        fiscal_year_start: 1,
        sales_threshold: "12000.00",
      });
      expect(entSettings.result?.structuredContent).toMatchObject({
        currency: "EUR",
        fiscal_year_start: 7,
        sales_threshold: "95000.00",
      });
    },
  );
});
