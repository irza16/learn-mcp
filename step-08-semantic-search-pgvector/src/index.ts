import { env } from "cloudflare:workers";
import { z } from "zod";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import {
  McpServer,
  type McpRequestContext,
} from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { MCP_RESOURCE_URL, AUTH_ISSUER_URL, AUTH_ORIGIN } from "./auth-urls";
import { createWorkerAuth } from "./auth";
import { companyPickerPage, consentPage, invitationPage, signInPage } from "./auth-pages";
import { forTenant } from "./db/client";
import { embed, embedOne, formatVectorLiteral } from "./embeddings";
import { hasRole, resolveTenant, tenantFromAuthInfo, tenantKey } from "./tenant";
import { decodeOrderCursor, encodeOrderCursor } from "./order-cursor";
import { createOrderQueries } from "./order-queries";
import {
  deletePolicyPassagesSql,
  findProductsSql,
  getPolicySimilarityThreshold,
  insertPolicyPassageSql,
  MAX_POLICY_DOCUMENT_CHARS,
  MAX_POLICY_RULES,
  searchSalesPolicySql,
  shapePolicySearchResult,
  shapeProductSearchResult,
  splitPolicyIntoRules,
  upsertPolicyDocumentSql,
  type PolicyPassageRow,
  type ProductMatchRow,
} from "./retrieval";
import {
  businessQueries,
  businessQuestions,
  compareRows,
  comparisonQueries,
  comparisonQuestions,
  listOrdersSql,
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

const listMyCompaniesOutputSchema = z.object({
  companies: z.array(z.object({
    name: z.string(),
    slug: z.string(),
    role: z.string(),
    active: z.boolean(),
  })),
  note: z.string(),
});

const companySettingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  fiscal_year_start: z.number().int().min(1).max(12),
  sales_threshold: z.string(),
});

const getCompanySettingsOutputSchema = companySettingsSchema.extend({
  cached: z.boolean(),
});

const updateCompanySettingsInputSchema = z.object({
  currency: z.string().trim()
    .regex(/^[A-Z]{3}$/, "currency must be a 3-letter uppercase ISO code such as USD or EUR.")
    .describe("3-letter uppercase ISO currency code (e.g. USD, EUR, GBP)."),
  fiscal_year_start: z.number().int().min(1).max(12)
    .describe("Starting month of the company's fiscal year (1 for January through 12 for December)."),
  sales_threshold: z.number().nonnegative().max(1_000_000_000)
    .describe("Non-negative sales threshold amount in the company's currency."),
}).strict();

const inviteMemberInputSchema = z.object({
  email: z.string().trim().email("Provide a valid email address.")
    .describe("Email address of the person to invite."),
  role: z.enum(["member", "admin"]).default("member")
    .describe("Role to grant when the invitee accepts (member or admin)."),
}).strict();

const inviteMemberOutputSchema = z.object({
  invitation_id: z.string(),
  email: z.string().email(),
  role: z.enum(["member", "admin"]),
  accept_url: z.string().url(),
  note: z.string(),
});

const removeMemberInputSchema = z.object({
  email: z.string().trim().email("Provide a valid email address.")
    .describe("Email address of the member to remove from this company."),
}).strict();

const removeMemberOutputSchema = z.object({
  removed_email: z.string().email(),
  message: z.string(),
});

const DEFAULT_COMPANY_SETTINGS = {
  currency: "USD",
  fiscal_year_start: 1,
  sales_threshold: "10000.00",
} as const;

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

const isoDateSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 10) === value;
  }, "Enter a valid calendar date in YYYY-MM-DD format.");

const dateRangeFields = {
  date_from: isoDateSchema.optional().describe("Inclusive start date (YYYY-MM-DD)."),
  date_to: isoDateSchema.optional().describe("Inclusive end date (YYYY-MM-DD)."),
};

function isValidDateRange({
  date_from,
  date_to,
}: {
  date_from?: string;
  date_to?: string;
}) {
  return date_from === undefined || date_to === undefined ||
    date_from <= date_to;
}

const listOrdersInputSchema = z.object({
  ...dateRangeFields,
  customer: z.string().trim().min(1).max(120).optional().describe(
    "Optional case-insensitive partial match against the customer's name.",
  ),
  product: z.string().trim().min(1).max(120).optional().describe(
    "Optional case-insensitive partial match against products on the order.",
  ),
  limit: z.number().int().min(1).max(50).default(20).describe(
    "Maximum orders to return, from 1 to 50. Defaults to 20.",
  ),
  cursor: z.string().min(1).max(8192).optional().describe(
    "Opaque next_cursor from the previous page; omit for the first page.",
  ),
}).refine(isValidDateRange, {
  path: ["date_to"],
  message: "date_to must be on or after date_from.",
});

const listOrdersRowSchema = z.object({
  id: z.string(),
  order_date: z.string(),
  customer_name: z.string(),
  total: z.string(),
});

const listOrdersOutputSchema = z.object({
  description: z.string(),
  orders: z.array(listOrdersRowSchema),
  next_cursor: z.string().nullable(),
});

const getSalesSummaryInputSchema = z.object({
  group_by: z.enum(["month", "product", "customer"]).describe(
    "Group revenue and distinct order count by calendar month, product, or customer.",
  ),
  ...dateRangeFields,
}).refine(isValidDateRange, {
  path: ["date_to"],
  message: "date_to must be on or after date_from.",
});

const getSalesSummaryOutputSchema = z.object({
  description: z.string(),
  group_by: z.enum(["month", "product", "customer"]),
  rows: z.array(z.object({
    key: z.string(),
    label: z.string(),
    revenue: z.string(),
    order_count: z.number().int().nonnegative(),
  })).max(50),
});

const createOrderInputSchema = z.object({
  customer_id: z.string().trim()
    .min(1, "Provide a non-empty customer_id.")
    .max(200, "customer_id must be at most 200 characters.")
    .describe("The ID of an existing customer in your company."),
  items: z.array(z.object({
    product_id: z.string().trim()
      .min(1, "Provide a non-empty product_id.")
      .max(200, "product_id must be at most 200 characters.")
      .describe("An existing product ID in your company."),
    quantity: z.number()
      .int("quantity must be an integer from 1 to 1000.")
      .min(1, "quantity must be an integer from 1 to 1000.")
      .max(1000, "quantity must be an integer from 1 to 1000.")
      .describe("Whole units to order, from 1 to 1000."),
  }).strict()).superRefine((items, context) => {
    const seen = new Set<string>();
    items.forEach((item, index) => {
      if (seen.has(item.product_id)) {
        context.addIssue({
          code: "custom",
          path: [index, "product_id"],
          message: "Remove duplicate product_ids; each product may appear once.",
        });
      }
      seen.add(item.product_id);
    });
  }).min(1, "Provide at least one order item.")
    .max(50, "At most 50 order items are allowed.")
    .describe("One to 50 distinct products with valid quantities."),
}).strict();

const createOrderOutputSchema = z.object({
  order_id: z.string(),
  customer_id: z.string(),
  order_date: isoDateSchema,
  total: z.string(),
  items: z.array(z.object({
    product_id: z.string(),
    quantity: z.number().int().min(1).max(1000),
    unit_price: z.string(),
  })),
});

class CreateOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CreateOrderError";
  }
}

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
  normalized_org_id: z.string(),
  flat_rows: queryRowsSchema,
  normalized_rows: queryRowsSchema,
  differences: z.array(z.object({
    key: z.record(z.string(), z.unknown()),
    flat: queryRowsSchema,
    normalized: queryRowsSchema,
    anomaly: z.string(),
  })),
});

const searchSalesPolicyInputSchema = z.object({
  question: z
    .string()
    .trim()
    .min(2)
    .max(500)
    .describe("The sales policy question in your own words."),
}).strict();

const searchSalesPolicyOutputSchema = z.object({
  abstained: z.boolean(),
  threshold: z.number(),
  message: z.string(),
  passages: z.array(z.object({
    document: z.string(),
    title: z.string(),
    line: z.number().int().positive(),
    content: z.string(),
    similarity: z.number(),
  })),
});

const findProductsInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(2)
    .max(500)
    .describe("Describe the product need or use case in your own words."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(10)
    .default(5)
    .describe("Maximum number of matching products to return (1 to 10)."),
}).strict();

const findProductsOutputSchema = z.object({
  message: z.string(),
  products: z.array(z.object({
    product_id: z.string(),
    name: z.string(),
    category_name: z.string(),
    unit_price: z.string(),
    description: z.string().nullable(),
    similarity: z.number(),
  })),
});

const addPolicyDocumentInputSchema = z.object({
  document_id: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/,
      "Use letters, numbers, dots, underscores, or hyphens (for example, discounts.md).",
    )
    .describe("Stable document identifier for citations (for example, discounts.md)."),
  title: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .describe("Human-readable document title (for example, Discounts Policy)."),
  content: z
    .string()
    .describe(
      `Policy text with one rule per line (max ${MAX_POLICY_DOCUMENT_CHARS} characters, max ${MAX_POLICY_RULES} rules). Replaces any previous version of this document for your company.`,
    ),
}).strict();

const addPolicyDocumentOutputSchema = z.object({
  document_id: z.string(),
  title: z.string(),
  passage_count: z.number().int().positive(),
  replaced_previous: z.boolean(),
  message: z.string(),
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

async function listUserCompanies(userId: string) {
  const result = await env.AUTH_DB.prepare(
    'SELECT "organization"."id" AS "id", "organization"."name" AS "name", "member"."role" AS "role" ' +
      'FROM "member" JOIN "organization" ON "organization"."id" = "member"."organizationId" ' +
      'WHERE "member"."userId" = ? ORDER BY "organization"."name"',
  ).bind(userId).all<{ id: string; name: string; role: string }>();
  return result.results;
}

async function createPersonalOrganizationForUser(
  auth: ReturnType<typeof createWorkerAuth>,
  request: Request,
  userId: string,
) {
  const slug = await personalOrganizationSlug(userId);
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
  return personal.id;
}

async function bindOrganizationAndContinue(
  auth: ReturnType<typeof createWorkerAuth>,
  request: Request,
  organizationId: string,
  oauthQuery: string,
) {
  await auth.api.setActiveOrganization({
    headers: request.headers,
    body: { organizationId },
  });

  const result = await auth.api.oauth2Continue({
    headers: request.headers,
    body: { postLogin: true, oauth_query: oauthQuery },
  });
  return Response.redirect(
    new URL(result.url, new URL(AUTH_ISSUER_URL).origin).href,
    303,
  );
}

async function readPostedOrganizationId(request: Request): Promise<string | null> {
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const body = (await request.json().catch(() => null)) as {
      organizationId?: unknown;
    } | null;
    return typeof body?.organizationId === "string" && body.organizationId.trim()
      ? body.organizationId.trim()
      : null;
  }
  const form = await request.formData().catch(() => null);
  const value = form?.get("organizationId");
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

async function handlePostLogin(request: Request) {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed.", { status: 405 });
  }

  const oauthQuery = await getVerifiedOAuthQuery(request);
  if (oauthQuery === null) {
    return new Response("Invalid or expired OAuth request.", { status: 400 });
  }

  const auth = createWorkerAuth(env.AUTH_DB, env.BETTER_AUTH_SECRET);
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    const signInUrl = new URL("/sign-in", AUTH_ISSUER_URL);
    signInUrl.search = new URL(request.url).search;
    return Response.redirect(signInUrl.href, 303);
  }

  if (request.method === "POST") {
    const organizationId = await readPostedOrganizationId(request);
    if (!organizationId) {
      return new Response("Choose a company to continue.", { status: 400 });
    }

    // Re-check membership on the server: never trust the posted organizationId.
    const membership = await env.AUTH_DB.prepare(
      'SELECT "organizationId" FROM "member" WHERE "userId" = ? AND "organizationId" = ? LIMIT 1',
    ).bind(session.user.id, organizationId).first<{ organizationId: string }>();
    if (!membership) {
      return new Response(
        "Forbidden (403): you are not a member of that company.",
        { status: 403 },
      );
    }

    return bindOrganizationAndContinue(auth, request, organizationId, oauthQuery);
  }

  const companies = await listUserCompanies(session.user.id);
  if (companies.length === 0) {
    const personalId = await createPersonalOrganizationForUser(
      auth,
      request,
      session.user.id,
    );
    return bindOrganizationAndContinue(auth, request, personalId, oauthQuery);
  }

  if (companies.length === 1) {
    return bindOrganizationAndContinue(auth, request, companies[0].id, oauthQuery);
  }

  return htmlResponse(companyPickerPage({ oauthQuery, companies }));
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

async function handleInvitationPage(request: Request, invitationId: string) {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed.", { status: 405 });
  }

  const auth = createWorkerAuth(env.AUTH_DB, env.BETTER_AUTH_SECRET);
  const authContext = await auth.$context;
  const invitation = await authContext.adapter.findOne<{
    id: string;
    organizationId: string;
    email: string;
    role: string | null;
    status: string;
    expiresAt: string | Date;
  }>({
    model: "invitation",
    where: [{ field: "id", value: invitationId }],
  });

  if (!invitation) {
    return new Response("Invitation not found.", { status: 404 });
  }

  const organization = await authContext.adapter.findOne<{
    id: string;
    name: string;
  }>({
    model: "organization",
    where: [{ field: "id", value: invitation.organizationId }],
  });
  const companyName = organization?.name ?? "Company";
  const expired = new Date(invitation.expiresAt).getTime() <= Date.now();
  const session = await auth.api.getSession({ headers: request.headers });

  if (request.method === "GET") {
    return htmlResponse(invitationPage({
      invitationId: invitation.id,
      companyName,
      role: invitation.role ?? "member",
      invitedEmail: invitation.email,
      signedInEmail: session?.user.email ?? null,
      emailVerified: Boolean(session?.user.emailVerified),
      status: invitation.status,
      expired,
    }));
  }

  if (!session) {
    return new Response("Sign in is required to accept an invitation.", { status: 401 });
  }
  if (!session.user.emailVerified) {
    return new Response(
      "Forbidden (403): your email address must be verified before accepting an invitation.",
      { status: 403 },
    );
  }
  if (session.user.email.toLowerCase() !== invitation.email.toLowerCase()) {
    return new Response(
      "Forbidden (403): this invitation can only be accepted by the invited email address.",
      { status: 403 },
    );
  }
  if (invitation.status !== "pending") {
    return new Response(`Invitation is already ${invitation.status}.`, { status: 409 });
  }
  if (expired) {
    return new Response("Invitation has expired.", { status: 410 });
  }

  const existingMember = await authContext.adapter.findOne<{ id: string }>({
    model: "member",
    where: [
      { field: "organizationId", value: invitation.organizationId },
      { field: "userId", value: session.user.id },
    ],
  });
  if (!existingMember) {
    await authContext.adapter.create({
      model: "member",
      data: {
        organizationId: invitation.organizationId,
        userId: session.user.id,
        role: invitation.role ?? "member",
        createdAt: new Date(),
      },
    });
  }

  await authContext.adapter.update({
    model: "invitation",
    where: [{ field: "id", value: invitation.id }],
    update: { status: "accepted" },
  });

  return htmlResponse(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Invitation accepted</title></head><body><main><h1>Welcome</h1><p>You have joined this company. Reconnect your MCP client and choose it when signing in.</p></main></body></html>`,
  );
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

async function safelyHandleAuth(
  operation: () => Promise<Response>,
): Promise<Response> {
  let status = 500;
  try {
    const response = await operation();
    if (response.status < 500) return response;
    status = response.status;
  } catch {
    // Auth providers may include internal database details in failures.
  }
  console.error("Authentication request failed.");
  return Response.json(
    { message: "Authentication request failed." },
    { status, headers: { "cache-control": "no-store" } },
  );
}

async function safely<T>(
  fallback: string,
  operation: () => Promise<T>,
): Promise<T | ReturnType<typeof toolError>> {
  try {
    return await operation();
  } catch {
    console.error("MCP data request failed.");
    return toolError(fallback);
  }
}

function createServer(context: McpRequestContext) {
  // Resolved once at the /mcp gate for this request. Every handler below uses
  // this context, and nothing else, for the company, user, role and tier.
  const tenant = tenantFromAuthInfo(context.authInfo);
  const server = new McpServer({
    name: "learn-mcp-step-08",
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
    async () =>
      safely(
        "Could not describe the sales schema.",
        async () => {
          const result = await forTenant(tenant, (client) =>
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
      ),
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
    async ({ question, limit, year }) =>
      safely(
        "Could not answer the sales question.",
        async () => {
          const query = businessQueries[question as BusinessQuestion];
          const from = `${year}-01-01`;
          const until = `${year}-12-31`;
          const result = await forTenant(tenant, (client) =>
            client.query(query.sql, [tenant.orgId, from, until, limit]),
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
      ),
  );

  server.registerTool(
    "list_orders",
    {
      title: "List sales orders",
      description:
        "Use when asked to find or browse individual orders, optionally filtered by date, customer name, or product name. Returns a small page of orders with each customer's name and the full order total, newest first. Use get_sales_summary for grouped totals instead.",
      inputSchema: listOrdersInputSchema,
      outputSchema: listOrdersOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ date_from, date_to, customer, product, limit, cursor }) =>
      safely(
        "Could not list sales orders.",
        async () => {
          let after: ReturnType<typeof decodeOrderCursor> | null = null;
          if (cursor !== undefined) {
            try {
              after = decodeOrderCursor(cursor);
            } catch {
              return toolError(
                "Invalid order cursor. Start again without a cursor.",
              );
            }
          }

          const result = await forTenant(tenant, (client) =>
            client.query<z.infer<typeof listOrdersRowSchema>>(listOrdersSql, [
              tenant.orgId,
              date_from ?? null,
              date_to ?? null,
              customer ?? null,
              product ?? null,
              after?.order_date ?? null,
              after?.id ?? null,
              limit + 1,
            ]),
          );
          const queriedOrders = z.array(listOrdersRowSchema).parse(result.rows);
          const hasMore = queriedOrders.length > limit;
          const orders = queriedOrders.slice(0, limit);
          const lastOrder = orders.at(-1);
          const output = listOrdersOutputSchema.parse({
            description:
              "Orders are sorted by order date descending, then order ID descending.",
            orders,
            next_cursor: hasMore && lastOrder
              ? encodeOrderCursor({
                order_date: lastOrder.order_date,
                id: lastOrder.id,
              })
              : null,
          });
          return {
            content: [{
              type: "text",
              text: `${output.description}\n${JSON.stringify(output.orders, null, 2)}`,
            }],
            structuredContent: output,
          };
        },
      ),
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Use for compact revenue and distinct order-count totals grouped by month, product, or customer, optionally within an inclusive date range. Returns at most 50 groups. Use list_orders when individual order records are needed.",
      inputSchema: getSalesSummaryInputSchema,
      outputSchema: getSalesSummaryOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ group_by, date_from, date_to }) =>
      safely(
        "Could not summarize sales.",
        async () => {
          const summaryQuestion = {
            month: "monthly_revenue",
            product: "top_products",
            customer: "best_customers",
          } as const;
          const query = businessQueries[summaryQuestion[group_by]];
          const result = await forTenant(tenant, (client) =>
            client.query<Record<string, unknown>>(query.sql, [
              tenant.orgId,
              date_from ?? null,
              date_to ?? null,
              50,
            ]),
          );
          const rows = result.rows.map((row) => {
            if (group_by === "month") {
              const month = String(row.month);
              return {
                key: month,
                label: month.slice(0, 7),
                revenue: String(row.revenue),
                order_count: Number(row.order_count),
              };
            }
            if (group_by === "product") {
              return {
                key: String(row.product_id),
                label: String(row.product_name),
                revenue: String(row.revenue),
                order_count: Number(row.order_count),
              };
            }
            return {
              key: String(row.customer_id),
              label: String(row.customer_name),
              revenue: String(row.revenue),
              order_count: Number(row.order_count),
            };
          });
          const output = getSalesSummaryOutputSchema.parse({
            description:
              `Revenue and distinct order count grouped by ${group_by}.`,
            group_by,
            rows,
          });
          return {
            content: [{
              type: "text",
              text: `${output.description}\n${JSON.stringify(output.rows, null, 2)}`,
            }],
            structuredContent: output,
          };
        },
      ),
  );

  server.registerTool(
    "create_order",
    {
      title: "Create a sales order",
      description:
        "Create an order for an existing customer using 1 to 50 distinct products from the signed-in company. Product prices are copied from the current catalog into the order lines. The company is determined from your authenticated account; do not provide an organization ID.",
      inputSchema: createOrderInputSchema,
      outputSchema: createOrderOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ customer_id, items }) => {
      try {
        const output = await forTenant(tenant, async (client) => {
          const customer = await client.query(
            createOrderQueries.customer,
            [tenant.orgId, customer_id],
          );
          if (customer.rowCount !== 1) {
            throw new CreateOrderError(
              "Resource not found in your company. Check the ID and retry.",
            );
          }

          const orderId = crypto.randomUUID();
          await client.query(
            createOrderQueries.insertOrder,
            [tenant.orgId, orderId, customer_id],
          );

          const insertedItems: {
            product_id: string;
            quantity: number;
            unit_price: string;
          }[] = [];
          for (const [index, item] of items.entries()) {
            const product = await client.query<{ unit_price: string }>(
              createOrderQueries.product,
              [tenant.orgId, item.product_id],
            );
            const unitPrice = product.rows[0]?.unit_price;
            if (unitPrice === undefined) {
              throw new CreateOrderError(
                "Resource not found in your company. Check the ID and retry.",
              );
            }

            await client.query(
              createOrderQueries.insertItem,
              [
                tenant.orgId,
                orderId,
                index + 1,
                item.product_id,
                item.quantity,
                unitPrice,
              ],
            );
            insertedItems.push({
              product_id: item.product_id,
              quantity: item.quantity,
              unit_price: unitPrice,
            });
          }

          const order = await client.query<{
            order_date: string;
            total: string;
          }>(
            createOrderQueries.readOrder,
            [tenant.orgId, orderId],
          );
          const orderRow = order.rows[0];
          if (!orderRow) {
            throw new Error("The inserted order could not be read.");
          }

          return createOrderOutputSchema.parse({
            order_id: orderId,
            customer_id,
            order_date: orderRow.order_date,
            total: orderRow.total,
            items: insertedItems,
          });
        });

        return {
          content: [{
            type: "text",
            text: `Created order ${output.order_id} for ${output.total}.`,
          }],
          structuredContent: output,
        };
      } catch (error) {
        if (error instanceof CreateOrderError) {
          return toolError(error.message);
        }
        console.error("Could not create sales order.");
        return toolError(
          "Could not confirm order creation. Check whether the order exists before retrying.",
        );
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat and normalized sales",
      description:
        "Use to compare one supported sales question between the original flat staging table and this company's normalized records, and inspect differences caused by data anomalies. The staging table is unscoped; normalized results are limited to the signed-in company's tenant.",
      inputSchema: compareDesignsInputSchema,
      outputSchema: compareDesignsOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ question, limit, year }) =>
      safely(
        "Could not compare the sales data.",
        async () => {
          const query = comparisonQueries[question as ComparisonQuestion];
          const from = `${year}-01-01`;
          const until = `${year + 1}-01-01`;
          const [flatResult, normalizedResult] = await forTenant(
            tenant,
            async (client) => {
              const flat = await client.query(query.flatSql, [
                from,
                until,
                limit,
              ]);
              const normalized = await client.query(query.normalizedSql, [
                tenant.orgId,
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
              `Compared ${question} for ${year}. The flat staging table is unscoped; normalized results use your company.`,
            normalized_org_id: tenant.orgId,
            flat_rows: flatResult.rows,
            normalized_rows: normalizedResult.rows,
            differences,
          });
          return {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
            structuredContent: output,
          };
        },
      ),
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
    async () =>
      safely(
        "Could not list company members.",
        async () => {
          // Membership was checked at the gate; the role decides what this
          // call may do inside the company.
          if (!hasRole(tenant, "admin")) {
            return forbiddenError(
              "only a company admin can list company members.",
            );
          }

          const result = await env.AUTH_DB.prepare(
            'SELECT "user"."id" AS "userId", "user"."name", "user"."email", "member"."role" FROM "member" JOIN "user" ON "user"."id" = "member"."userId" WHERE "member"."organizationId" = ? ORDER BY "user"."name"',
          ).bind(tenant.orgId).all<z.infer<typeof companyMemberSchema>>();
          const members = result.results.map((member) =>
            companyMemberSchema.parse(member)
          );
          const output = listCompanyMembersOutputSchema.parse({ members });

          return {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
            structuredContent: output,
          };
        },
      ),
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company the signed-in user belongs to and show which one this connection speaks for. No tool switches companies; reconnect to work in a different company.",
      inputSchema: z.object({}),
      outputSchema: listMyCompaniesOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () =>
      safely(
        "Could not list your companies.",
        async () => {
          const result = await env.AUTH_DB.prepare(
            'SELECT "organization"."id" AS "orgId", "organization"."name", "organization"."slug", "member"."role" FROM "member" JOIN "organization" ON "organization"."id" = "member"."organizationId" WHERE "member"."userId" = ? ORDER BY "organization"."name"',
          ).bind(tenant.userId).all<{
            orgId: string;
            name: string;
            slug: string;
            role: string;
          }>();

          const output = listMyCompaniesOutputSchema.parse({
            companies: result.results.map((row) => ({
              name: row.name,
              slug: row.slug,
              role: row.role,
              active: row.orgId === tenant.orgId,
            })),
            note:
              "This connection speaks for one company for its whole life. To work in another company, reconnect and choose it when signing in.",
          });

          return {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
            structuredContent: output,
          };
        },
      ),
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read the signed-in company's currency, fiscal year start month, and sales threshold. Available to any member of the company.",
      inputSchema: z.object({}),
      outputSchema: getCompanySettingsOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async () =>
      safely(
        "Could not load company settings.",
        async () => {
          const cacheKey = tenantKey(tenant, "settings");
          const cachedRaw = await env.SETTINGS_KV.get(cacheKey, "json");
          const cachedParsed = companySettingsSchema.safeParse(cachedRaw);
          if (cachedParsed.success) {
            const output = getCompanySettingsOutputSchema.parse({
              ...cachedParsed.data,
              cached: true,
            });
            return {
              content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
              structuredContent: output,
            };
          }

          const row = await forTenant(tenant, async (client) => {
            const result = await client.query<{
              currency: string;
              fiscal_year_start: number;
              sales_threshold: string;
            }>(
              `SELECT currency, fiscal_year_start, sales_threshold::text AS sales_threshold
               FROM public.company_settings
               WHERE org_id = $1
               LIMIT 1`,
              [tenant.orgId],
            );
            return result.rows[0] ?? null;
          });

          const settings = companySettingsSchema.parse(
            row ?? DEFAULT_COMPANY_SETTINGS,
          );
          await env.SETTINGS_KV.put(cacheKey, JSON.stringify(settings));

          const output = getCompanySettingsOutputSchema.parse({
            ...settings,
            cached: false,
          });
          return {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
            structuredContent: output,
          };
        },
      ),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Update the signed-in company's currency, fiscal year start month, and sales threshold, and clear the cached settings. Only company admins can use this tool.",
      inputSchema: updateCompanySettingsInputSchema,
      outputSchema: companySettingsSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ currency, fiscal_year_start, sales_threshold }) =>
      safely(
        "Could not update company settings.",
        async () => {
          if (!hasRole(tenant, "admin")) {
            return forbiddenError(
              "only a company admin can update company settings.",
            );
          }

          const updated = await forTenant(tenant, async (client) => {
            const result = await client.query<{
              currency: string;
              fiscal_year_start: number;
              sales_threshold: string;
            }>(
              `INSERT INTO public.company_settings
                 (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
               VALUES ($1, $2, $3, $4, now())
               ON CONFLICT (org_id)
               DO UPDATE SET currency = EXCLUDED.currency,
                             fiscal_year_start = EXCLUDED.fiscal_year_start,
                             sales_threshold = EXCLUDED.sales_threshold,
                             updated_at = now()
               RETURNING currency, fiscal_year_start, sales_threshold::text AS sales_threshold`,
              [tenant.orgId, currency, fiscal_year_start, sales_threshold.toFixed(2)],
            );
            return result.rows[0];
          });

          const output = companySettingsSchema.parse(updated);
          await env.SETTINGS_KV.delete(tenantKey(tenant, "settings"));

          return {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
            structuredContent: output,
          };
        },
      ),
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a company member",
      description:
        "Create an invitation for a user to join the signed-in company with the given role. No email is sent; share the returned accept URL with the invitee. Only company admins can use this tool.",
      inputSchema: inviteMemberInputSchema,
      outputSchema: inviteMemberOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ email, role }) =>
      safely(
        "Could not create the company invitation.",
        async () => {
          if (!hasRole(tenant, "admin")) {
            return forbiddenError(
              "only a company admin can invite members.",
            );
          }

          const normalizedEmail = email.toLowerCase();
          const auth = createWorkerAuth(env.AUTH_DB, env.BETTER_AUTH_SECRET);
          const authContext = await auth.$context;

          const existingUser = await authContext.adapter.findOne<{ id: string }>({
            model: "user",
            where: [{ field: "email", value: normalizedEmail }],
          });
          if (existingUser) {
            const existingMember = await authContext.adapter.findOne<{ id: string }>({
              model: "member",
              where: [
                { field: "organizationId", value: tenant.orgId },
                { field: "userId", value: existingUser.id },
              ],
            });
            if (existingMember) {
              return toolError("That user is already a member of this company.");
            }
          }

          const invitation = (await authContext.adapter.create({
            model: "invitation",
            data: {
              organizationId: tenant.orgId,
              email: normalizedEmail,
              role,
              status: "pending",
              expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
              createdAt: new Date(),
              inviterId: tenant.userId,
            },
          })) as { id: string; email: string; role: string };

          const output = inviteMemberOutputSchema.parse({
            invitation_id: invitation.id,
            email: normalizedEmail,
            role,
            accept_url: new URL(`/invitations/${invitation.id}`, AUTH_ORIGIN).href,
            note:
              "No email was sent. Share the accept_url with the invitee; they must sign in with a verified email matching this address.",
          });
          return {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
            structuredContent: output,
          };
        },
      ),
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a company member",
      description:
        "Remove a member from the signed-in company by email address. Their access token is refused on their next call. Only company admins can use this tool.",
      inputSchema: removeMemberInputSchema,
      outputSchema: removeMemberOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ email }) =>
      safely(
        "Could not remove the company member.",
        async () => {
          if (!hasRole(tenant, "admin")) {
            return forbiddenError(
              "only a company admin can remove members.",
            );
          }

          const normalizedEmail = email.toLowerCase();
          const auth = createWorkerAuth(env.AUTH_DB, env.BETTER_AUTH_SECRET);
          const authContext = await auth.$context;

          const targetUser = await authContext.adapter.findOne<{
            id: string;
            email: string;
          }>({
            model: "user",
            where: [{ field: "email", value: normalizedEmail }],
          });
          if (!targetUser) {
            return toolError("Member not found in your company.");
          }
          if (targetUser.id === tenant.userId) {
            return toolError("You cannot remove yourself from the company.");
          }

          const membership = await authContext.adapter.findOne<{
            id: string;
            role: string;
          }>({
            model: "member",
            where: [
              { field: "organizationId", value: tenant.orgId },
              { field: "userId", value: targetUser.id },
            ],
          });
          if (!membership) {
            return toolError("Member not found in your company.");
          }
          if (membership.role === "owner" && tenant.role !== "owner") {
            return forbiddenError("only a company owner can remove an owner.");
          }

          await authContext.adapter.delete({
            model: "member",
            where: [{ field: "id", value: membership.id }],
          });

          const output = removeMemberOutputSchema.parse({
            removed_email: normalizedEmail,
            message: "Member removed. Their access token will be refused on the next call.",
          });
          return {
            content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
            structuredContent: output,
          };
        },
      ),
  );

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search sales policies",
      description:
        "Search the signed-in company's sales policies (discounts, returns, credit terms) by meaning. Always cite the document and line number of every passage you use (for example, discounts.md line 1). If abstained is true, tell the user plainly that the company's sales policies do not cover the question and do not invent a rule. The company is determined from your authenticated account; do not provide an organization ID.",
      inputSchema: searchSalesPolicyInputSchema,
      outputSchema: searchSalesPolicyOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) =>
      safely(
        "Could not search the company's sales policies.",
        async () => {
          const vector = await embedOne(question, env);
          const vectorLiteral = formatVectorLiteral(vector);
          const threshold = getPolicySimilarityThreshold(env);

          const result = await forTenant(tenant, (client) =>
            client.query<PolicyPassageRow>(searchSalesPolicySql, [
              tenant.orgId,
              vectorLiteral,
            ]),
          );

          const output = searchSalesPolicyOutputSchema.parse(
            shapePolicySearchResult(result.rows, threshold),
          );
          const summary = output.abstained
            ? output.message
            : [
                output.message,
                ...output.passages.map(
                  (p) =>
                    `[${p.document} line ${p.line}] (similarity ${p.similarity}): ${p.content}`,
                ),
              ].join("\n");

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: output,
          };
        },
      ),
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Find products in the signed-in company's catalog by meaning from their descriptions (for example, 'something for keeping vaccines cold'). Always cite the product name, product_id, and description for every product you recommend. The company is determined from your authenticated account; do not provide an organization ID.",
      inputSchema: findProductsInputSchema,
      outputSchema: findProductsOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) =>
      safely(
        "Could not search the company's product catalog.",
        async () => {
          const vector = await embedOne(query, env);
          const vectorLiteral = formatVectorLiteral(vector);

          const result = await forTenant(tenant, (client) =>
            client.query<ProductMatchRow>(findProductsSql, [
              tenant.orgId,
              vectorLiteral,
              limit,
            ]),
          );

          const output = findProductsOutputSchema.parse(
            shapeProductSearchResult(result.rows),
          );
          const summary =
            output.products.length === 0
              ? output.message
              : [
                  output.message,
                  ...output.products.map(
                    (p) =>
                      `- ${p.name} (${p.product_id}, ${p.category_name}, $${p.unit_price}, similarity ${p.similarity}): ${p.description ?? ""}`,
                  ),
                ].join("\n");

          return {
            content: [{ type: "text", text: summary }],
            structuredContent: output,
          };
        },
      ),
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a sales policy document",
      description:
        "Admin-only tool (company admin or owner). Splits a policy document into one passage per rule, embeds each rule, and atomically replaces any previous version of that document for the signed-in company. The company and role are taken from your authenticated account; do not provide an organization ID.",
      inputSchema: addPolicyDocumentInputSchema,
      outputSchema: addPolicyDocumentOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ document_id, title, content }) =>
      safely(
        "Could not store the policy document.",
        async () => {
          if (!hasRole(tenant, "admin")) {
            return forbiddenError(
              "only a company admin or owner can add or replace policy documents.",
            );
          }

          const parsed = splitPolicyIntoRules(content);
          if (!parsed.ok) {
            return toolError(parsed.error);
          }

          // Embed before opening the database transaction so Workers AI I/O
          // never holds a Postgres transaction open and an embedding failure
          // leaves any previous version of the document untouched.
          const vectors = await embed(
            parsed.rules.map((rule) => rule.content),
            env,
          );
          const formattedVectors = vectors.map((vector) =>
            formatVectorLiteral(vector),
          );

          const replacedPrevious = await forTenant(tenant, async (client) => {
            await client.query(upsertPolicyDocumentSql, [
              tenant.orgId,
              document_id,
              title,
            ]);
            const deleted = await client.query(deletePolicyPassagesSql, [
              tenant.orgId,
              document_id,
            ]);
            for (let i = 0; i < parsed.rules.length; i++) {
              await client.query(insertPolicyPassageSql, [
                tenant.orgId,
                document_id,
                parsed.rules[i].line,
                parsed.rules[i].content,
                formattedVectors[i],
              ]);
            }
            return (deleted.rowCount ?? 0) > 0;
          });

          const output = addPolicyDocumentOutputSchema.parse({
            document_id,
            title,
            passage_count: parsed.rules.length,
            replaced_previous: replacedPrevious,
            message: replacedPrevious
              ? `Replaced ${document_id} (${title}) with ${parsed.rules.length} embedded rule passage(s).`
              : `Stored ${document_id} (${title}) with ${parsed.rules.length} embedded rule passage(s).`,
          });

          return {
            content: [{ type: "text", text: output.message }],
            structuredContent: output,
          };
        },
      ),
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
      return safelyHandleAuth(() => handlePostLogin(request));
    }
    if (pathname === "/consent") {
      return safelyHandleAuth(() => handleConsentPage(request));
    }
    const invitationMatch = /^\/invitations\/([^/]+)$/.exec(pathname);
    if (invitationMatch) {
      return safelyHandleAuth(() =>
        handleInvitationPage(request, decodeURIComponent(invitationMatch[1]))
      );
    }
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return safelyHandleAuth(() =>
        createWorkerAuth(env.AUTH_DB, env.BETTER_AUTH_SECRET).handler(request)
      );
    }
    if (pathname === "/mcp") {
      const auth = createWorkerAuth(env.AUTH_DB, env.BETTER_AUTH_SECRET);
      return safelyHandleAuth(() => requireMcpAuth(auth, async (authenticatedRequest, claims) => {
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

        // The company comes only from the verified token. Membership and role
        // are read fresh from the database on every request, so a removed
        // member or demoted admin loses access on the next call.
        const resolution = await resolveTenant(
          env.AUTH_DB,
          { orgId, userId },
          crypto.randomUUID(),
        );
        if (!resolution.ok) {
          return Response.json(
            { error: "forbidden", error_description: `Forbidden (403): ${resolution.reason}` },
            { status: 403, headers: { "cache-control": "no-store" } },
          );
        }

        return handler.fetch(authenticatedRequest, {
          authInfo: {
            token: bearerToken,
            clientId,
            scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
            ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
            resource: new URL(MCP_RESOURCE_URL),
            extra: { tenant: resolution.tenant },
          },
        });
      }, {
        issuer: AUTH_ISSUER_URL,
        resource: MCP_RESOURCE_URL,
        requiredScopes: ["mcp:tools"],
      })(request));
    }
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
