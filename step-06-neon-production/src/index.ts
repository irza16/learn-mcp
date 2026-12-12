import { env } from "cloudflare:workers";
import { z } from "zod";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import {
  McpServer,
  type AuthInfo,
  type McpRequestContext,
} from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { MCP_RESOURCE_URL, AUTH_ISSUER_URL } from "./auth-urls";
import { createWorkerAuth } from "./auth";
import { consentPage, signInPage } from "./auth-pages";
import { withDatabaseClient } from "./db/client";
import {
  businessQueries,
  businessQuestions,
  compareRows,
  comparisonQueries,
  comparisonQuestions,
  schemaDescriptionSql,
  type BusinessQuestion,
  type ComparisonQuestion,
} from "./queries";

const companyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string().email(),
  role: z.string(),
});

const listCompanyMembersOutputSchema = z.object({
  members: z.array(companyMemberSchema),
});

const answerBusinessQuestionInputSchema = z.object({
  question: z.enum(businessQuestions).describe(
    "The fixed business question to answer; arbitrary SQL is not accepted.",
  ),
  limit: z.number().int().min(1).max(50).default(10).describe(
    "Maximum result rows, from 1 to 50. Defaults to 10.",
  ),
  year: z.number().int().default(2026).describe(
    "Calendar year to query. Defaults to 2026.",
  ),
});

const queryRowsSchema = z.array(z.record(z.string(), z.unknown()));
const answerBusinessQuestionOutputSchema = z.object({
  description: z.string(),
  rows: queryRowsSchema,
});

const describeSchemaOutputSchema = z.object({
  tables: z.array(z.object({
    table_name: z.string(),
    columns: z.array(z.object({
      name: z.string(),
      type: z.string(),
      nullable: z.boolean(),
    })),
    primary_key: z.array(z.string()),
    foreign_keys: z.array(z.object({
      columns: z.array(z.string()),
      references_table: z.string(),
      references_columns: z.array(z.string()),
    })),
  })),
});

const compareDesignsInputSchema = z.object({
  question: z.enum(comparisonQuestions).describe(
    "Choose best_customers, revenue_by_customer_city, or top_products.",
  ),
  limit: z.number().int().min(1).max(50).default(10),
  year: z.number().int().default(2026),
});

const compareDesignsOutputSchema = z.object({
  description: z.string(),
  normalized_org_id: z.literal("demo"),
  flat_rows: queryRowsSchema,
  normalized_rows: queryRowsSchema,
  differences: z.array(z.object({
    key: z.record(z.string(), z.unknown()),
    flat: queryRowsSchema,
    normalized: queryRowsSchema,
    anomaly: z.string(),
  })),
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

async function getCurrentRole({ userId, orgId }: Principal): Promise<string | null> {
  const membership = await env.AUTH_DB
    .prepare('SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1')
    .bind(orgId, userId)
    .first<{ role: string }>();
  return membership?.role ?? null;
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
    name: "learn-mcp-step-05",
    version: "1.0.0",
  });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "Use when you need to understand the sales tables, their columns, primary keys, or foreign-key relationships before answering a data question. Returns structure only, with no sample rows.",
      inputSchema: z.object({}),
      outputSchema: describeSchemaOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () => {
      if (await getCurrentRole(principal) === null) {
        return forbiddenError("the user is no longer a member of this company.");
      }

      const result = await withDatabaseClient((client) =>
        client.query(schemaDescriptionSql),
      );
      const output = describeSchemaOutputSchema.parse({
        tables: result.rows,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Use to answer one of the supported sales questions with this company's records. Choose a question from the fixed list; arbitrary SQL and questions outside that list are not supported.",
      inputSchema: answerBusinessQuestionInputSchema,
      outputSchema: answerBusinessQuestionOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ question, limit, year }) => {
      if (await getCurrentRole(principal) === null) {
        return forbiddenError("the user is no longer a member of this company.");
      }

      const query = businessQueries[question as BusinessQuestion];
      const from = `${year}-01-01`;
      const until = `${year + 1}-01-01`;
      const result = await withDatabaseClient((client) =>
        client.query(query.sql, [principal.orgId, from, until, limit]),
      );
      const output = answerBusinessQuestionOutputSchema.parse({
        description: `${query.description} Year: ${year}.`,
        rows: result.rows,
      });
      return {
        content: [{
          type: "text",
          text: `${output.description}\n${JSON.stringify(output.rows, null, 2)}`,
        }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat and normalized sales",
      description:
        "Use to compare one supported sales question between the original flat staging table and the normalized schema, and inspect any differences caused by data anomalies. The staging table has no tenant ID, so this tool always compares it with normalized demo data (org_id 'demo'), not the signed-in company's records.",
      inputSchema: compareDesignsInputSchema,
      outputSchema: compareDesignsOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ question, limit, year }) => {
      if (await getCurrentRole(principal) === null) {
        return forbiddenError("the user is no longer a member of this company.");
      }

      const query = comparisonQueries[question as ComparisonQuestion];
      const from = `${year}-01-01`;
      const until = `${year + 1}-01-01`;
      const [flatResult, normalizedResult] = await withDatabaseClient(
        async (client) => {
          const flat = await client.query(query.flatSql, [from, until, limit]);
          const normalized = await client.query(query.normalizedSql, [
            "demo",
            from,
            until,
            limit,
          ]);
          return [flat, normalized] as const;
        },
      );
      const differences = compareRows(
        question as ComparisonQuestion,
        flatResult.rows,
        normalizedResult.rows,
      );
      const output = compareDesignsOutputSchema.parse({
        description:
          `Compared ${question} for ${year}. The flat staging table is unscoped; normalized results use org_id 'demo'.`,
        normalized_org_id: "demo",
        flat_rows: flatResult.rows,
        normalized_rows: normalizedResult.rows,
        differences,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
        structuredContent: output,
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
