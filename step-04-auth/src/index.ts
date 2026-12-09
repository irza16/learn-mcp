import { env } from "cloudflare:workers";
import { z } from "zod";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type AuthInfo,
  type McpRequestContext,
} from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { MCP_RESOURCE_URL, AUTH_ISSUER_URL } from "./auth-urls";
import { createWorkerAuth } from "./auth";
import { consentPage, signInPage } from "./auth-pages";

const noteCategorySchema = z.enum(["call", "follow_up", "pricing", "other"]);

const noteSchema = z.object({
  id: z.string().uuid(),
  title: z.string().min(1).max(120),
  content: z.string().min(1).max(2000),
  category: noteCategorySchema,
  createdAt: z.string().datetime(),
});

const noteSummarySchema = noteSchema.omit({ content: true });
const noteIdSchema = z.string().uuid();

const listNotesInputSchema = z.object({
  limit: z.number().int().min(1).max(50).default(50).describe(
    "Maximum number of notes to return. Defaults to 50; the hard maximum is 50.",
  ),
  cursor: z.string().min(1).max(2048).optional().describe(
    "Opaque cursor returned by the previous list_notes call. Omit for the first page.",
  ),
});

const listNotesOutputSchema = z.object({
  notes: z.array(noteSummarySchema),
  nextCursor: z.string().nullable(),
});

const getNoteInputSchema = z.object({
  id: z.string().uuid().describe("The UUID returned when the note was created or listed."),
});

const getNoteOutputSchema = z.object({
  note: noteSchema,
});

const createNoteInputSchema = z.object({
  title: z.string().trim().min(1).max(120).describe(
    "Short title for the sales note, up to 120 characters.",
  ),
  content: z.string().trim().min(1).max(2000).describe(
    "The note text, up to 2,000 characters. Include only details the user wants saved.",
  ),
  category: noteCategorySchema.default("other").describe(
    "Note category: call, follow_up, pricing, or other. Defaults to other.",
  ),
});

const createNoteOutputSchema = z.object({
  note: noteSchema,
});

const deleteNoteInputSchema = z.object({
  id: z.string().uuid().describe("The UUID of the saved note to permanently delete."),
});

const deleteNoteOutputSchema = z.object({
  id: z.string().uuid(),
  deleted: z.boolean(),
});

const companyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string().email(),
  role: z.string(),
});

const listCompanyMembersOutputSchema = z.object({
  members: z.array(companyMemberSchema),
});

function htmlResponse(html: string) {
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

async function getVerifiedOAuthQuery(request: Request) {
  const query = new URL(request.url).search.slice(1);
  const secret = env.BETTER_AUTH_SECRET;
  if (!query || !secret || !(await verifyOAuthQueryParams(query, secret))) {
    return null;
  }
  return query;
}

async function personalOrganizationSlug(userId: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(userId),
  );
  const suffix = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("").slice(0, 32);
  return `personal-${suffix}`;
}

async function ensurePersonalOrganization(
  auth: ReturnType<typeof createWorkerAuth>,
  request: Request,
) {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return null;

  const slug = await personalOrganizationSlug(session.user.id);
  let organizations = await auth.api.listOrganizations({ headers: request.headers });
  let personal = organizations.find((organization) => organization.slug === slug);

  if (!personal) {
    try {
      personal = await auth.api.createOrganization({
        headers: request.headers,
        body: {
          name: "Personal company",
          slug,
          keepCurrentActiveOrganization: true,
        },
      });
    } catch (error) {
      organizations = await auth.api.listOrganizations({ headers: request.headers });
      personal = organizations.find((organization) => organization.slug === slug);
      if (!personal) throw error;
    }
  }

  if (!personal) {
    throw new Error("Could not create or find the user's personal company.");
  }

  await auth.api.setActiveOrganization({
    headers: request.headers,
    body: { organizationId: personal.id },
  });
  return session;
}

async function handlePostLogin(request: Request) {
  if (request.method !== "GET") return new Response("Method not allowed.", { status: 405 });

  const oauthQuery = await getVerifiedOAuthQuery(request);
  if (oauthQuery === null) return new Response("Invalid or expired OAuth request.", { status: 400 });

  const auth = createWorkerAuth(env.AUTH_DB, env.BETTER_AUTH_SECRET);
  const session = await ensurePersonalOrganization(auth, request);
  if (!session) {
    const signInUrl = new URL("/sign-in", AUTH_ISSUER_URL);
    signInUrl.search = new URL(request.url).search;
    return Response.redirect(signInUrl.href, 303);
  }

  const result = await auth.api.oauth2Continue({
    headers: request.headers,
    body: { postLogin: true, oauth_query: oauthQuery },
  });
  return Response.redirect(
    new URL(result.url, new URL(AUTH_ISSUER_URL).origin).href,
    303,
  );
}

async function handleConsentPage(request: Request) {
  if (request.method !== "GET") return new Response("Method not allowed.", { status: 405 });

  const oauthQuery = await getVerifiedOAuthQuery(request);
  if (oauthQuery === null) return new Response("Invalid or expired OAuth request.", { status: 400 });

  const auth = createWorkerAuth(env.AUTH_DB, env.BETTER_AUTH_SECRET);
  if (!(await auth.api.getSession({ headers: request.headers }))) {
    return new Response("Sign in is required before granting access.", { status: 401 });
  }

  const params = new URLSearchParams(oauthQuery);
  const clientId = params.get("client_id");
  if (!clientId) return new Response("The OAuth request has no client ID.", { status: 400 });

  const client = await auth.api.getOAuthClientPublic({
    headers: request.headers,
    query: { client_id: clientId },
  });
  const redirectUri = params.get("redirect_uri") ?? "";
  let redirectHost = redirectUri;
  try {
    redirectHost = new URL(redirectUri).host || redirectUri;
  } catch {
    // Display non-URL native callback schemes in full.
  }
  const scopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);

  return htmlResponse(consentPage(
    client.client_name ?? "OAuth client",
    redirectHost,
    scopes,
  ));
}

type Principal = {
  userId: string;
  orgId: string;
};

function getPrincipal(authInfo: AuthInfo | undefined): Principal {
  const extra = authInfo?.extra;
  if (
    typeof extra?.userId !== "string" ||
    typeof extra.orgId !== "string"
  ) {
    throw new Error("The verified MCP token is missing its user or company identity.");
  }
  return { userId: extra.userId, orgId: extra.orgId };
}

const userNotesPrefix = ({ orgId, userId }: Principal) =>
  `org:${orgId}:user:${userId}:note:`;
const noteKey = (principal: Principal, id: string) => `${userNotesPrefix(principal)}${id}`;

async function getCurrentRole({ userId, orgId }: Principal): Promise<string | null> {
  const membership = await env.AUTH_DB
    .prepare('SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1')
    .bind(orgId, userId)
    .first<{ role: string }>();
  return membership?.role ?? null;
}

async function listAllNotes(principal: Principal) {
  const notes: z.infer<typeof noteSchema>[] = [];
  let cursor: string | undefined;

  while (true) {
    const page = await env.NOTES.list({
      prefix: userNotesPrefix(principal),
      limit: 1000,
      ...(cursor === undefined ? {} : { cursor }),
    });
    const storedNotes = await Promise.all(
      page.keys.map(async ({ name }) => ({
        key: name,
        value: await env.NOTES.get<unknown>(name, "json"),
      })),
    );

    for (const { key, value } of storedNotes) {
      if (value === null) continue;
      const parsed = noteSchema.safeParse(value);
      if (!parsed.success) {
        throw new Error(`Saved note at ${key} is unreadable; inspect or remove that KV record.`);
      }
      notes.push(parsed.data);
    }

    if (page.list_complete) return notes;
    if (page.cursor === undefined) {
      throw new Error("KV returned an incomplete note list without a continuation cursor.");
    }
    cursor = page.cursor;
  }
}

async function readNote(principal: Principal, uri: URL, id: string) {
  if (!noteIdSchema.safeParse(id).success) {
    throw new ResourceNotFoundError(uri.href);
  }

  const value = await env.NOTES.get<unknown>(noteKey(principal, id), "json");
  if (value === null) throw new ResourceNotFoundError(uri.href);

  const parsed = noteSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Saved note ${id} is unreadable; inspect or remove its KV record.`);
  }
  return parsed.data;
}

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

function forbiddenError(message: string) {
  return toolError(`Forbidden (403): ${message}`);
}

function createServer(context: McpRequestContext) {
  const principal = getPrincipal(context.authInfo);
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "1.0.0",
  });

  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        if (await getCurrentRole(principal) === null) {
          throw new Error("Forbidden (403): the user is no longer a member of this company.");
        }
        return {
          resources: (await listAllNotes(principal)).map((note) => ({
            uri: `note://${note.id}`,
            name: note.title,
            description: `Sales note in the ${note.category} category.`,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Sales notes",
      description: "Read a saved sales note by its UUID.",
      mimeType: "text/plain",
    },
    async (uri, { id }) => {
      if (typeof id !== "string") throw new ResourceNotFoundError(uri.href);
      if (await getCurrentRole(principal) === null) {
        throw new Error("Forbidden (403): the user is no longer a member of this company.");
      }
      const note = await readNote(principal, uri, id);
      return {
        contents: [{
          uri: uri.href,
          mimeType: "text/plain",
          text: `${note.title}\nCategory: ${note.category}\n\n${note.content}`,
        }],
      };
    },
  );

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize sales notes",
      description: "Summarize saved sales notes, optionally limited to one category.",
      argsSchema: z.object({
        category: noteCategorySchema.optional().describe(
          "Optional note category to summarize: call, follow_up, pricing, or other.",
        ),
      }),
    },
    ({ category }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: [
            `Summarize the saved sales notes${category === undefined ? "" : ` in the "${category}" category`}.`,
            "Use the list_notes tool to find notes and their categories, following every page cursor until the list is complete.",
            "For each matching note, read its note://{id} resource to get the full text; use get_note if you need its structured fields.",
            "Base the summary only on notes you actually read. Group related account context, call out follow-ups or pricing requests, and say when there are no matching notes.",
          ].join("\n\n"),
        },
      }],
    }),
  );

  server.registerTool(
    "list_notes",
    {
      title: "List sales notes",
      description:
        "List saved sales-rep notes for finding a note or reviewing recent account context. Returns note IDs, titles, categories and creation times, not full note text; use get_note to read one note. The text response contains the full JSON page and nextCursor; keep calling with that cursor until it is null.",
      inputSchema: listNotesInputSchema,
      outputSchema: listNotesOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ limit, cursor }) => {
      if (await getCurrentRole(principal) === null) {
        return forbiddenError("the user is no longer a member of this company.");
      }
      const page = await env.NOTES.list({
        prefix: userNotesPrefix(principal),
        limit,
        ...(cursor === undefined ? {} : { cursor }),
      });

      const storedNotes = await Promise.all(
        page.keys.map(async ({ name }) => ({
          key: name,
          value: await env.NOTES.get<unknown>(name, "json"),
        })),
      );
      const notes: z.infer<typeof noteSummarySchema>[] = [];

      for (const { key, value } of storedNotes) {
        const parsed = noteSchema.safeParse(value);
        if (!parsed.success) {
          return toolError(
            `Saved note at ${key} is unreadable. It was not included; inspect or remove that KV record before retrying.`,
          );
        }
        notes.push(noteSummarySchema.parse(parsed.data));
      }

      if (!page.list_complete && page.cursor === undefined) {
        return toolError("The note list is incomplete and KV did not return a continuation cursor. Retry the list.");
      }
      const output = listNotesOutputSchema.parse({
        notes,
        nextCursor: page.list_complete ? null : page.cursor,
      });

      return {
        content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get a sales note",
      description:
        "Read the full text of one saved sales-rep note by its UUID. Use when the user asks for a particular note or needs the details behind an item returned by list_notes.",
      inputSchema: getNoteInputSchema,
      outputSchema: getNoteOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ id }) => {
      if (await getCurrentRole(principal) === null) {
        return forbiddenError("the user is no longer a member of this company.");
      }
      const value = await env.NOTES.get<unknown>(noteKey(principal, id), "json");
      if (value === null) {
        return toolError(`No saved note has ID ${id}. Use list_notes to find an existing note.`);
      }

      const parsed = noteSchema.safeParse(value);
      if (!parsed.success) {
        return toolError(`Saved note ${id} is unreadable. Inspect or remove its KV record before retrying.`);
      }

      return {
        content: [{
          type: "text",
          text: `${parsed.data.title} (${parsed.data.category}): ${parsed.data.content}`,
        }],
        structuredContent: { note: parsed.data },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a sales note",
      description:
        "Save a sales-rep note with a short title, note text and category. Use when the user asks to record or remember account context, such as a customer call or a pricing request. Returns the new note and its UUID.",
      inputSchema: createNoteInputSchema,
      outputSchema: createNoteOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ title, content, category }) => {
      if (await getCurrentRole(principal) === null) {
        return forbiddenError("the user is no longer a member of this company.");
      }
      const note = noteSchema.parse({
        id: crypto.randomUUID(),
        title,
        content,
        category,
        createdAt: new Date().toISOString(),
      });
      await env.NOTES.put(noteKey(principal, note.id), JSON.stringify(note));
      handler.notify.resourcesChanged();

      return {
        content: [{ type: "text", text: `Created note "${note.title}" with ID ${note.id}.` }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a sales note",
      description:
        "Permanently remove one saved sales-rep note by its UUID. Use for an explicit request to delete a particular note; this tool does not edit or archive notes.",
      inputSchema: deleteNoteInputSchema,
      outputSchema: deleteNoteOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ id }) => {
      if (await getCurrentRole(principal) === null) {
        return forbiddenError("the user is no longer a member of this company.");
      }
      const key = noteKey(principal, id);
      const value = await env.NOTES.get(key);
      if (value === null) {
        return toolError(`No saved note has ID ${id}. Use list_notes to find an existing note.`);
      }

      await env.NOTES.delete(key);
      handler.notify.resourcesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description: "List the users and roles in the signed-in user's company. Only company admins can use this tool.",
      inputSchema: z.object({}),
      outputSchema: listCompanyMembersOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () => {
      const role = await getCurrentRole(principal);
      if (role !== "admin" && role !== "owner") {
        return forbiddenError("only a company admin can list company members.");
      }

      const result = await env.AUTH_DB.prepare(
        'SELECT "user"."id" AS "userId", "user"."name", "user"."email", "member"."role" FROM "member" JOIN "user" ON "user"."id" = "member"."userId" WHERE "member"."organizationId" = ? ORDER BY "user"."name"',
      ).bind(principal.orgId).all<z.infer<typeof companyMemberSchema>>();
      const members = result.results.map((member) => companyMemberSchema.parse(member));
      const output = listCompanyMembersOutputSchema.parse({ members });

      return {
        content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
        structuredContent: output,
      };
    },
  );

  return server;
}

const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/sign-in" && request.method === "GET") {
      return htmlResponse(signInPage());
    }
    if (pathname === "/post-login") {
      return handlePostLogin(request);
    }
    if (pathname === "/consent") {
      return handleConsentPage(request);
    }
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return createWorkerAuth(env.AUTH_DB, env.BETTER_AUTH_SECRET).handler(request);
    }
    if (pathname === "/mcp") {
      const auth = createWorkerAuth(env.AUTH_DB, env.BETTER_AUTH_SECRET);
      return requireMcpAuth(auth, async (authenticatedRequest, claims) => {
        const userId = claims.sub;
        const orgId = claims.orgId;
        const clientId = claims.azp;
        const bearerToken = /^Bearer\s+(.+)$/i.exec(
          authenticatedRequest.headers.get("authorization") ?? "",
        )?.[1];

        if (
          typeof userId !== "string" ||
          typeof orgId !== "string" ||
          typeof clientId !== "string" ||
          bearerToken === undefined
        ) {
          return new Response("Forbidden: the access token has no user or company identity.", {
            status: 403,
          });
        }

        return handler.fetch(authenticatedRequest, {
          authInfo: {
            token: bearerToken,
            clientId,
            scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
            ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
            resource: new URL(MCP_RESOURCE_URL),
            extra: { userId, orgId },
          },
        });
      }, {
        issuer: AUTH_ISSUER_URL,
        resource: MCP_RESOURCE_URL,
        requiredScopes: ["mcp:tools"],
      })(request);
    }
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
