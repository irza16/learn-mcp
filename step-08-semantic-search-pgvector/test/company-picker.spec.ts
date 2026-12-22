import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigration from "../migrations/0001_auth.sql?raw";
import { AUTH_ORIGIN, MCP_RESOURCE_URL } from "../src/auth-urls";

const REDIRECT_URI = "https://client.example.test/callback";
let registeredClientId = "";

async function pkceChallenge(verifier: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function signUpUser(email: string, password = "StrongPassword123!") {
  const response = await exports.default!.fetch(
    new Request(`${AUTH_ORIGIN}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": `198.51.100.${Math.floor(Math.random() * 200) + 1}`,
      },
      body: JSON.stringify({ name: "Picker User", email, password }),
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const body = (await response.json()) as { user: { id: string } };
  const setCookie = response.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  return { userId: body.user.id, cookie: setCookie!.split(";")[0] };
}

async function addOrgAndMember(
  orgId: string,
  orgName: string,
  userId?: string,
  role = "member",
) {
  await env.AUTH_DB.prepare(
    'INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, CURRENT_TIMESTAMP)',
  ).bind(orgId, orgName, `slug-${orgId}`).run();
  if (userId) {
    await env.AUTH_DB.prepare(
      'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)',
    ).bind(`m-${crypto.randomUUID()}`, orgId, userId, role).run();
  }
}

async function startOAuthToPostLogin(cookie: string) {
  const verifier = `verifier-${crypto.randomUUID()}-padding-for-pkce-length`;
  const challenge = await pkceChallenge(verifier);
  const authorizeUrl = new URL(`${AUTH_ORIGIN}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", registeredClientId);
  authorizeUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authorizeUrl.searchParams.set("scope", "mcp:tools");
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", MCP_RESOURCE_URL);
  authorizeUrl.searchParams.set("state", crypto.randomUUID());

  const authorizeRes = await exports.default!.fetch(
    new Request(authorizeUrl.href, {
      method: "GET",
      headers: { cookie },
      redirect: "manual",
    }),
  );
  expect(authorizeRes.status).toBe(302);
  const location = authorizeRes.headers.get("location");
  expect(location).toBeTruthy();
  const postLoginUrl = new URL(location!, AUTH_ORIGIN);
  expect(postLoginUrl.pathname).toBe("/post-login");
  return postLoginUrl;
}

async function getActiveOrganizationId(userId: string) {
  const row = await env.AUTH_DB.prepare(
    'SELECT "activeOrganizationId" FROM "session" WHERE "userId" = ? ORDER BY "createdAt" DESC LIMIT 1',
  ).bind(userId).first<{ activeOrganizationId: string | null }>();
  return row?.activeOrganizationId ?? null;
}

beforeAll(async () => {
  const existing = await env.AUTH_DB
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'member'")
    .first();
  if (existing === null) {
    await env.AUTH_DB.exec(authMigration);
  }

  const regRes = await exports.default!.fetch(
    new Request(`${AUTH_ORIGIN}/api/auth/oauth2/register`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.250",
      },
      body: JSON.stringify({
        client_name: "Picker Test Client",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    }),
  );
  expect(regRes.status, await regRes.clone().text()).toBe(201);
  const regBody = (await regRes.json()) as { client_id: string };
  registeredClientId = regBody.client_id;
});

describe("OAuth post-login company picker", () => {
  it("skips the picker and binds automatically when the user belongs to one company", async () => {
    const { userId, cookie } = await signUpUser(`one-org-${crypto.randomUUID()}@example.test`);
    const orgId = `picker-one-${crypto.randomUUID()}`;
    await addOrgAndMember(orgId, "Solo Company", userId, "admin");

    const postLoginUrl = await startOAuthToPostLogin(cookie);
    const response = await exports.default!.fetch(
      new Request(postLoginUrl.href, { headers: { cookie }, redirect: "manual" }),
    );
    expect(response.status).toBe(303);
    const nextLocation = new URL(response.headers.get("location")!, AUTH_ORIGIN);
    expect(nextLocation.pathname).not.toBe("/post-login");
    expect(await getActiveOrganizationId(userId)).toBe(orgId);
  });

  it("shows only the user's own two companies, binds the chosen one on POST, and does not loop", async () => {
    const { userId, cookie } = await signUpUser(`two-org-${crypto.randomUUID()}@example.test`);
    const orgAlpha = `picker-alpha-${crypto.randomUUID()}`;
    const orgBeta = `picker-beta-${crypto.randomUUID()}`;
    const orgOutsider = `picker-outsider-${crypto.randomUUID()}`;
    await addOrgAndMember(orgAlpha, "Alpha Logistics", userId, "admin");
    await addOrgAndMember(orgBeta, "Beta Freight", userId, "member");
    await addOrgAndMember(orgOutsider, "Gamma Outsider");

    const postLoginUrl = await startOAuthToPostLogin(cookie);
    const pickerRes = await exports.default!.fetch(
      new Request(postLoginUrl.href, { headers: { cookie }, redirect: "manual" }),
    );
    expect(pickerRes.status).toBe(200);
    const html = await pickerRes.text();
    expect(html).toContain("Alpha Logistics");
    expect(html).toContain("Beta Freight");
    expect(html).not.toContain("Gamma Outsider");
    expect(html).not.toContain(orgOutsider);
    expect(postLoginUrl.searchParams.has("organizationId")).toBe(false);

    // Submit Beta Freight via POST /post-login.
    const form = new URLSearchParams({ organizationId: orgBeta });
    const submitRes = await exports.default!.fetch(
      new Request(postLoginUrl.href, {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
        redirect: "manual",
      }),
    );
    expect(submitRes.status).toBe(303);
    const nextUrl = new URL(submitRes.headers.get("location")!, AUTH_ORIGIN);
    expect(nextUrl.pathname).not.toBe("/post-login");
    expect(await getActiveOrganizationId(userId)).toBe(orgBeta);

    // Following the continuation URL must not loop back to /post-login.
    const nextRes = await exports.default!.fetch(
      new Request(nextUrl.href, { headers: { cookie }, redirect: "manual" }),
    );
    expect(nextRes.status).toBe(200);
    expect(await nextRes.text()).toContain("Authorize Stockroom");
  });

  it("refuses POST with a company ID the user does not belong to", async () => {
    const { userId, cookie } = await signUpUser(`forged-org-${crypto.randomUUID()}@example.test`);
    const orgOwn1 = `picker-own1-${crypto.randomUUID()}`;
    const orgOwn2 = `picker-own2-${crypto.randomUUID()}`;
    const orgForeign = `picker-foreign-${crypto.randomUUID()}`;
    await addOrgAndMember(orgOwn1, "Own One", userId, "member");
    await addOrgAndMember(orgOwn2, "Own Two", userId, "member");
    await addOrgAndMember(orgForeign, "Foreign Corp");

    const postLoginUrl = await startOAuthToPostLogin(cookie);
    const submitRes = await exports.default!.fetch(
      new Request(postLoginUrl.href, {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ organizationId: orgForeign }).toString(),
      }),
    );
    expect(submitRes.status).toBe(403);
    expect(await submitRes.text()).toContain("Forbidden (403)");
    expect(await getActiveOrganizationId(userId)).not.toBe(orgForeign);
  });

  it("auto-creates a Personal company only when the user has no memberships", async () => {
    const { userId, cookie } = await signUpUser(`no-org-${crypto.randomUUID()}@example.test`);

    const postLoginUrl = await startOAuthToPostLogin(cookie);
    const response = await exports.default!.fetch(
      new Request(postLoginUrl.href, { headers: { cookie }, redirect: "manual" }),
    );
    expect(response.status).toBe(303);
    const nextUrl = new URL(response.headers.get("location")!, AUTH_ORIGIN);
    expect(nextUrl.pathname).not.toBe("/post-login");

    const activeOrgId = await getActiveOrganizationId(userId);
    expect(activeOrgId).toBeTruthy();
    const org = await env.AUTH_DB.prepare(
      'SELECT "name" FROM "organization" WHERE "id" = ?',
    ).bind(activeOrgId).first<{ name: string }>();
    expect(org?.name).toBe("Personal company");
  });
});
