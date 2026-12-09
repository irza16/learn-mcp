import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createWorkerAuth } from "../src/auth";
import { consentPage } from "../src/auth-pages";
import { AUTH_ISSUER_URL, AUTH_ORIGIN, MCP_RESOURCE_URL } from "../src/auth-urls";
import authMigration from "../migrations/0001_auth.sql?raw";

const TEST_AUTH_SECRET = "test-only-secret-with-at-least-32-characters";
const ORG_ID = "test-company";
const ADMIN_ID = "test-admin";
const MEMBER_ID = "test-member";
const OWNER_ID = "test-owner";
let adminToken: string;
let memberToken: string;
let ownerToken: string;

beforeAll(async () => {
  await env.AUTH_DB.exec(authMigration);
  await env.AUTH_DB.prepare(
    'INSERT OR REPLACE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, CURRENT_TIMESTAMP)',
  ).bind(ORG_ID, "Test Company", ORG_ID).run();

  for (const [id, name, email, role] of [
    [ADMIN_ID, "Test Admin", "admin@example.com", "admin"],
    [MEMBER_ID, "Test Member", "member@example.com", "member"],
    [OWNER_ID, "Test Owner", "owner@example.com", "owner"],
  ]) {
    await env.AUTH_DB.prepare(
      'INSERT OR REPLACE INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
    ).bind(id, name, email).run();
    await env.AUTH_DB.prepare(
      'INSERT OR REPLACE INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)',
    ).bind(`membership-${id}`, ORG_ID, id, role).run();
  }

  adminToken = await createAccessToken(ADMIN_ID, ORG_ID);
  memberToken = await createAccessToken(MEMBER_ID, ORG_ID);
  ownerToken = await createAccessToken(OWNER_ID, ORG_ID);
});

async function createAccessToken(
  userId: string,
  orgId: string,
  audience = MCP_RESOURCE_URL,
  expiresAt = Math.floor(Date.now() / 1000) + 3600,
) {
  const auth = createWorkerAuth(env.AUTH_DB, TEST_AUTH_SECRET);
  const result = await auth.api.signJWT({
    body: {
      payload: {
        sub: userId,
        orgId,
        iss: AUTH_ISSUER_URL,
        aud: audience,
        azp: "test-client",
        scope: "mcp:tools",
        iat: Math.floor(Date.now() / 1000),
        exp: expiresAt,
      },
    },
  });
  return result.token;
}

const userNoteKey = (userId: string, noteId: string) =>
  `org:${ORG_ID}:user:${userId}:note:${noteId}`;

type ToolCallResult = {
  result?: {
    content?: { text?: string }[];
    resources?: { uri: string; name: string; description?: string; mimeType?: string }[];
    contents?: { uri: string; text?: string; mimeType?: string }[];
    messages?: { role: string; content: { type: string; text?: string } }[];
    description?: string;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
  error?: { message?: string };
};

async function fetchMcp(
  method: string,
  params: Record<string, unknown> = {},
  token?: string,
) {
  return exports.default.fetch(
    new Request("https://worker.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            protocolVersion: "2026-07-28",
            capabilities: {},
          },
        },
      }),
    }),
  );
}

function expectProtectedResourceChallenge(response: Response) {
  const challenge = response.headers.get("www-authenticate");
  expect(challenge).toContain("resource_metadata=");
  expect(challenge).toContain(
    new URL("/.well-known/oauth-protected-resource/mcp", MCP_RESOURCE_URL).href,
  );
}

async function postAuth(
  path: string,
  body: Record<string, unknown>,
  auth = createWorkerAuth(env.AUTH_DB, TEST_AUTH_SECRET),
) {
  return auth.handler(new Request(`${AUTH_ISSUER_URL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

async function callMcp(
  method: string,
  params: Record<string, unknown>,
  token = adminToken,
): Promise<ToolCallResult> {
  const response = await fetchMcp(method, params, token);

  expect(response.status, await response.clone().text()).toBe(200);
  const responseText = await response.text();
  const data = responseText
    .split(/\r?\n/)
    .find((line) => line.startsWith("data: "));
  return JSON.parse(data === undefined ? responseText : data.slice("data: ".length)) as ToolCallResult;
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  token = adminToken,
): Promise<ToolCallResult> {
  return callMcp("tools/call", { name, arguments: args }, token);
}

describe("OAuth browser pages", () => {
  it("serves the sign-in and create-account form", async () => {
    const response = await exports.default.fetch(
      new Request(`${AUTH_ORIGIN}/sign-in`),
    );
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(html).toContain('type="email"');
    expect(html).toContain('type="password"');
    expect(html).toContain(">Sign in</button>");
    expect(html).toContain(">Create account</button>");
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("creates an account and then signs in with it", async () => {
    const auth = createWorkerAuth(env.AUTH_DB, TEST_AUTH_SECRET);
    const email = `auth-${crypto.randomUUID()}@example.com`;
    const password = "test-password-12345";

    const signup = await postAuth("/sign-up/email", {
      name: "OAuth Page Test",
      email,
      password,
    }, auth);
    expect(signup.status, await signup.clone().text()).toBe(200);

    const signin = await postAuth("/sign-in/email", { email, password }, auth);
    expect(signin.status, await signin.clone().text()).toBe(200);
    expect(await signin.json()).toMatchObject({
      user: { email },
    });
  });

  it("continues login only to this server's signed post-login page", async () => {
    const auth = createWorkerAuth(env.AUTH_DB, env.BETTER_AUTH_SECRET);
    const registration = await postAuth("/oauth2/register", {
      client_name: "Test connector",
      redirect_uris: ["https://client.example/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "web",
    }, auth);
    expect(registration.status, await registration.clone().text()).toBe(201);
    const { client_id: clientId } = await registration.json() as { client_id: string };

    const authorizeUrl = new URL(`${AUTH_ISSUER_URL}/oauth2/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://client.example/callback",
      scope: "mcp:tools",
      state: "test-state",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      resource: MCP_RESOURCE_URL,
    }).toString();

    const authorize = await auth.handler(new Request(authorizeUrl, {
      headers: { accept: "text/html" },
    }));
    expect(authorize.status).toBe(302);
    const authorizeLocation = authorize.headers.get("location");
    expect(
      authorizeLocation,
      `${await authorize.clone().text()} ${JSON.stringify([...authorize.headers])}`,
    ).toBeTruthy();
    const signInUrl = new URL(authorizeLocation!, AUTH_ORIGIN);
    expect(signInUrl.pathname).toBe("/sign-in");

    const email = `oauth-${crypto.randomUUID()}@example.com`;
    const password = "test-password-12345";
    const signup = await postAuth("/sign-up/email", {
      name: "OAuth Redirect Test",
      email,
      password,
    }, auth);
    expect(signup.status, await signup.clone().text()).toBe(200);
    const account = await signup.json() as { user: { id: string } };

    const signin = await postAuth("/sign-in/email", {
      email,
      password,
      oauth_query: signInUrl.search.slice(1),
    }, auth);
    expect(signin.status, await signin.clone().text()).toBe(200);
    const result = await signin.json() as { url?: string };
    expect(result.url).toBeDefined();
    const continuation = new URL(result.url!, AUTH_ORIGIN);
    expect(continuation.origin).toBe(AUTH_ORIGIN);
    expect(continuation.pathname).toBe("/post-login");
    expect(continuation.searchParams.get("redirect_uri")).toBe(
      "https://client.example/callback",
    );
    expect(continuation.searchParams.get("state")).toBe("test-state");

    const sessionCookie = signin.headers.get("set-cookie")?.split(";")[0];
    expect(sessionCookie).toBeTruthy();
    const continued = await exports.default.fetch(new Request(continuation, {
      redirect: "manual",
      headers: { cookie: sessionCookie! },
    }));
    expect(continued.status).toBe(303);
    const next = new URL(continued.headers.get("location") ?? "", AUTH_ORIGIN);
    expect(next.origin).toBe(AUTH_ORIGIN);

    const activeSession = await env.AUTH_DB.prepare(
      'SELECT "activeOrganizationId" FROM "session" WHERE "userId" = ? ORDER BY "createdAt" DESC LIMIT 1',
    ).bind(account.user.id).first<{ activeOrganizationId: string | null }>();
    expect(activeSession?.activeOrganizationId).toBeTruthy();

    const personalCompany = await env.AUTH_DB.prepare(
      'SELECT "slug" FROM "organization" WHERE "id" = ?',
    ).bind(activeSession?.activeOrganizationId).first<{ slug: string }>();
    expect(personalCompany?.slug).toMatch(/^personal-[a-f0-9]{32}$/);
  });

  it("escapes untrusted OAuth details in the consent page", () => {
    const html = consentPage('<img src=x onerror="alert(1)">', "<script>", [
      "mcp:tools",
      "<script>",
    ]);

    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain('<img src=x onerror="alert(1)">');
  });
});

describe("notes tools", () => {
  it("creates, lists, reads and deletes a note in KV", async () => {
    let noteId: string | undefined;

    try {
      const created = await callTool("create_note", {
        title: "Karachi Foods price list",
        content: "Ali asked for a price list on Friday.",
        category: "pricing",
      });
      expect(created.result?.isError).not.toBe(true);

      const createdNote = created.result?.structuredContent?.note as
        | { id: string; title: string; content: string; category: string }
        | undefined;
      expect(createdNote).toMatchObject({
        title: "Karachi Foods price list",
        content: "Ali asked for a price list on Friday.",
        category: "pricing",
      });
      noteId = createdNote?.id;
      expect(noteId).toBeDefined();

      const listed = await callTool("list_notes", {});
      const listContent = listed.result?.structuredContent as
        | {
            notes: { id: string; title: string; category: string }[];
            nextCursor: string | null;
          }
        | undefined;
      expect(listContent?.notes.some((note) => note.id === noteId)).toBe(true);
      const listText = listed.result?.content?.[0]?.text ?? "";
      expect(listText).toContain(noteId);
      expect(listText).toContain("Karachi Foods price list");
      expect(listText).toContain("pricing");
      expect(JSON.parse(listText)).toEqual(listContent);

      const fetched = await callTool("get_note", { id: noteId });
      expect(fetched.result?.structuredContent?.note).toMatchObject({
        id: noteId,
        title: "Karachi Foods price list",
      });

      const deleted = await callTool("delete_note", { id: noteId });
      expect(deleted.result?.structuredContent).toEqual({ id: noteId, deleted: true });

      const missing = await callTool("get_note", { id: noteId });
      expect(missing.result?.isError).toBe(true);
      expect(missing.result?.content?.[0]?.text).toContain("Use list_notes");

      const missingDelete = await callTool("delete_note", { id: noteId });
      expect(missingDelete.result?.isError).toBe(true);
      expect(missingDelete.result?.content?.[0]?.text).toContain("Use list_notes");
    } finally {
      if (noteId !== undefined) {
        await env.NOTES.delete(userNoteKey(ADMIN_ID, noteId));
      }
    }
  }, 15000);

  it("returns every default-sized page with its continuation cursor in text", async () => {
    const notes = Array.from({ length: 51 }, (_, index) => ({
      id: crypto.randomUUID(),
      title: `Paginated note ${index}`,
      content: `Pagination test note ${index}.`,
      category: "other",
      createdAt: new Date().toISOString(),
    }));

    try {
      for (const note of notes) {
        await env.NOTES.put(userNoteKey(ADMIN_ID, note.id), JSON.stringify(note));
      }

      const first = await callTool("list_notes", {});
      const firstText = first.result?.content?.[0]?.text ?? "";
      const firstPage = JSON.parse(firstText) as {
        notes: { id: string }[];
        nextCursor: string | null;
      };
      expect(firstPage.notes).toHaveLength(50);
      expect(firstPage.nextCursor).toEqual(expect.any(String));
      expect(firstText).toContain(notes[0].id);
      expect(firstText).toContain(notes[0].title);

      const second = await callTool("list_notes", {
        cursor: firstPage.nextCursor,
      });
      const secondText = second.result?.content?.[0]?.text ?? "";
      const secondPage = JSON.parse(secondText) as {
        notes: { id: string }[];
        nextCursor: string | null;
      };
      expect(secondPage.notes).toHaveLength(1);
      expect(secondPage.nextCursor).toBeNull();

      const returnedIds = [
        ...firstPage.notes.map(({ id }) => id),
        ...secondPage.notes.map(({ id }) => id),
      ];
      expect(returnedIds).toHaveLength(notes.length);
      expect(returnedIds).toEqual(expect.arrayContaining(notes.map(({ id }) => id)));
    } finally {
      await Promise.all(notes.map(({ id }) => env.NOTES.delete(userNoteKey(ADMIN_ID, id))));
    }
  }, 30000);

  it("rejects a note with an invalid category", async () => {
    const invalid = await callTool("create_note", {
      title: "Invalid category",
      content: "This should not be saved.",
      category: "urgent",
    });

    const message = invalid.result?.content?.map(({ text }) => text ?? "").join("\n")
      ?? invalid.error?.message;
    expect(message?.toLowerCase()).toContain("category");
    expect(message).toContain("call");
  });
});

describe("MCP authentication", () => {
  it("returns 401 with protected-resource metadata when the token is missing", async () => {
    const response = await fetchMcp("tools/list");

    expect(response.status).toBe(401);
    expectProtectedResourceChallenge(response);
  });

  it("rejects a token whose audience is not this MCP resource", async () => {
    const wrongAudienceToken = await createAccessToken(
      ADMIN_ID,
      ORG_ID,
      "https://another.example/mcp",
    );
    const response = await fetchMcp("tools/list", {}, wrongAudienceToken);

    expect(response.status).toBe(401);
    expectProtectedResourceChallenge(response);
  });

  it("rejects an expired token before handling an MCP request", async () => {
    const expiredToken = await createAccessToken(
      ADMIN_ID,
      ORG_ID,
      MCP_RESOURCE_URL,
      Math.floor(Date.now() / 1000) - 60,
    );
    const response = await fetchMcp("tools/list", {}, expiredToken);

    expect(response.status).toBe(401);
    expectProtectedResourceChallenge(response);
  });
});

describe("organization membership enforcement", () => {
  it("denies every data tool before touching KV when the token company has no membership", async () => {
    const outsiderToken = await createAccessToken(ADMIN_ID, "unjoined-company");
    const kvGet = vi.spyOn(env.NOTES, "get");
    const kvList = vi.spyOn(env.NOTES, "list");
    const kvPut = vi.spyOn(env.NOTES, "put");
    const kvDelete = vi.spyOn(env.NOTES, "delete");

    try {
      const calls: [string, Record<string, unknown>][] = [
        ["create_note", { title: "No access", content: "Must not be saved." }],
        ["get_note", { id: crypto.randomUUID() }],
        ["list_notes", {}],
        ["delete_note", { id: crypto.randomUUID() }],
        ["list_company_members", {}],
      ];

      for (const [name, args] of calls) {
        const result = await callTool(name, args, outsiderToken);
        expect(result.result?.isError, name).toBe(true);
        expect(result.result?.content?.[0]?.text, name).toContain("Forbidden (403)");
      }

      expect(kvGet).not.toHaveBeenCalled();
      expect(kvList).not.toHaveBeenCalled();
      expect(kvPut).not.toHaveBeenCalled();
      expect(kvDelete).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("per-user note isolation", () => {
  it("does not let one user list or read another user's note", async () => {
    let noteId: string | undefined;

    try {
      const created = await callTool("create_note", {
        title: "Member-only note",
        content: "Visible only to its owner.",
      }, memberToken);
      noteId = (
        created.result?.structuredContent?.note as { id: string } | undefined
      )?.id;
      expect(noteId).toBeDefined();

      const listed = await callTool("list_notes", {}, adminToken);
      const listContent = listed.result?.structuredContent as
        | { notes: { id: string }[] }
        | undefined;
      expect(listContent?.notes.some((note) => note.id === noteId)).toBe(false);

      const fetched = await callTool("get_note", { id: noteId }, adminToken);
      expect(fetched.result?.isError).toBe(true);
      expect(fetched.result?.content?.[0]?.text).toContain("No saved note");
    } finally {
      if (noteId !== undefined) {
        await env.NOTES.delete(userNoteKey(MEMBER_ID, noteId));
      }
    }
  });
});

describe("company member administration", () => {
  it("denies members and lets admins list their company's members", async () => {
    const denied = await callTool("list_company_members", {}, memberToken);
    expect(denied.result?.isError).toBe(true);
    expect(denied.result?.content?.[0]?.text).toContain("Forbidden (403)");

    const allowed = await callTool("list_company_members", {}, adminToken);
    const membersText = allowed.result?.content?.[0]?.text ?? "";
    expect(membersText).toContain(ADMIN_ID);
    expect(membersText).toContain("Test Admin");
    expect(membersText).toContain("admin@example.com");
    expect(membersText).toContain('"role": "admin"');
    expect(membersText).toContain(MEMBER_ID);
    expect(membersText).toContain("member@example.com");
    expect(membersText).toContain('"role": "member"');
    expect(JSON.parse(membersText)).toEqual(allowed.result?.structuredContent);
    expect(allowed.result?.structuredContent?.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: ADMIN_ID, role: "admin" }),
        expect.objectContaining({ userId: MEMBER_ID, role: "member" }),
        expect.objectContaining({ userId: OWNER_ID, role: "owner" }),
      ]),
    );

    const ownerAllowed = await callTool("list_company_members", {}, ownerToken);
    expect(ownerAllowed.result?.isError).not.toBe(true);
  });
});

describe("OAuth authorization server metadata", () => {
  it("serves protected-resource metadata at the challenged URL", async () => {
    const response = await exports.default.fetch(
      new Request(
        new URL("/.well-known/oauth-protected-resource/mcp", MCP_RESOURCE_URL),
      ),
    );

    expect(response.status).toBe(200);
    const metadata = await response.json() as Record<string, unknown>;
    expect(metadata.resource).toBe(MCP_RESOURCE_URL);
    expect(metadata.authorization_servers).toEqual([AUTH_ISSUER_URL]);
  });

  it("advertises DCR with the canonical issuer and PKCE", async () => {
    const response = await createWorkerAuth(env.AUTH_DB, TEST_AUTH_SECRET).handler(
      new Request("https://learn-mcp-step-04.iz1.workers.dev/api/auth/.well-known/oauth-authorization-server"),
    );

    expect(response.status).toBe(200);
    const metadata = await response.json() as Record<string, unknown>;
    expect(metadata.issuer).toBe(AUTH_ISSUER_URL);
    expect(metadata.registration_endpoint).toBe(
      `${AUTH_ISSUER_URL}/oauth2/register`,
    );
    expect(metadata.client_id_metadata_document_supported).not.toBe(true);
    expect(metadata.code_challenge_methods_supported).toContain("S256");
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
  });
});

describe("note resources", () => {
  it("lists notes and reads their text by URI", async () => {
    const note = {
      id: crypto.randomUUID(),
      title: "Resource test note",
      content: "Follow up about the delivery schedule.",
      category: "follow_up",
      createdAt: new Date().toISOString(),
    };
    await env.NOTES.put(userNoteKey(ADMIN_ID, note.id), JSON.stringify(note));

    try {
      const listed = await callMcp("resources/list", {});
      const resources = listed.result?.resources;
      expect(resources).toContainEqual(expect.objectContaining({
        uri: `note://${note.id}`,
        name: note.title,
        description: "Sales note in the follow_up category.",
        mimeType: "text/plain",
      }));

      const read = await callMcp("resources/read", { uri: `note://${note.id}` });
      const contents = read.result?.contents;
      expect(contents).toEqual([{
        uri: `note://${note.id}`,
        mimeType: "text/plain",
        text: `${note.title}\nCategory: follow_up\n\n${note.content}`,
      }]);
    } finally {
      await env.NOTES.delete(userNoteKey(ADMIN_ID, note.id));
    }
  });

  it("returns a resource-not-found error for an unknown note", async () => {
    const missing = await callMcp("resources/read", {
      uri: `note://${crypto.randomUUID()}`,
    });
    expect(missing.error?.message).toContain("Resource not found");
  });
});

describe("summarize_notes prompt", () => {
  it("uses note tools and resources and applies the optional category", async () => {
    const prompt = await callMcp("prompts/get", {
      name: "summarize_notes",
      arguments: { category: "pricing" },
    });
    const text = prompt.result?.messages?.[0]?.content.text;

    expect(prompt.error).toBeUndefined();
    expect(text).toContain('"pricing" category');
    expect(text).toContain("list_notes");
    expect(text).toContain("note://{id}");
    expect(text).toContain("get_note");
  });

  it("summarizes all categories when the optional argument is omitted", async () => {
    const prompt = await callMcp("prompts/get", {
      name: "summarize_notes",
      arguments: {},
    });
    const text = prompt.result?.messages?.[0]?.content.text;

    expect(prompt.error).toBeUndefined();
    expect(text).toContain("Summarize the saved sales notes.");
    expect(text).not.toContain("undefined category");
  });
});
