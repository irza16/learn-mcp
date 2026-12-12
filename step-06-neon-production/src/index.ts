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
import { forTenant } from "./db/client";
import { decodeOrderCursor, encodeOrderCursor } from "./order-cursor";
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
  const principal = getPrincipal(context.authInfo);
  const server = new McpServer({
    name: "learn-mcp-step-06",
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
          if (await getCurrentRole(principal) === null) {
            return forbiddenError(
              "the user is no longer a member of this company.",
            );
          }

          const result = await forTenant(principal, (client) =>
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
          if (await getCurrentRole(principal) === null) {
            return forbiddenError(
              "the user is no longer a member of this company.",
            );
          }

          const query = businessQueries[question as BusinessQuestion];
          const from = `${year}-01-01`;
          const until = `${year}-12-31`;
          const result = await forTenant(principal, (client) =>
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

          if (await getCurrentRole(principal) === null) {
            return forbiddenError(
              "the user is no longer a member of this company.",
            );
          }

          const result = await forTenant(principal, (client) =>
            client.query<z.infer<typeof listOrdersRowSchema>>(listOrdersSql, [
              principal.orgId,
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
          if (await getCurrentRole(principal) === null) {
            return forbiddenError(
              "the user is no longer a member of this company.",
            );
          }

          const summaryQuestion = {
            month: "monthly_revenue",
            product: "top_products",
            customer: "best_customers",
          } as const;
          const query = businessQueries[summaryQuestion[group_by]];
          const result = await forTenant(principal, (client) =>
            client.query<Record<string, unknown>>(query.sql, [
              principal.orgId,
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
      if (await getCurrentRole(principal) === null) {
        return forbiddenError("the user is no longer a member of this company.");
      }

      try {
        const output = await forTenant(principal, async (client) => {
          const customer = await client.query(
            `SELECT customer_id
             FROM sales.customers
             WHERE org_id = $1 AND customer_id = $2
             FOR KEY SHARE`,
            [principal.orgId, customer_id],
          );
          if (customer.rowCount !== 1) {
            throw new CreateOrderError(
              "Resource not found in your company. Check the ID and retry.",
            );
          }

          const orderId = crypto.randomUUID();
          await client.query(
            `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
             VALUES ($1, $2, $3, CURRENT_DATE)`,
            [principal.orgId, orderId, customer_id],
          );

          const insertedItems: {
            product_id: string;
            quantity: number;
            unit_price: string;
          }[] = [];
          for (const [index, item] of items.entries()) {
            const product = await client.query<{ unit_price: string }>(
              `SELECT unit_price::text AS unit_price
               FROM sales.products
               WHERE org_id = $1 AND product_id = $2
               FOR SHARE`,
              [principal.orgId, item.product_id],
            );
            const unitPrice = product.rows[0]?.unit_price;
            if (unitPrice === undefined) {
              throw new CreateOrderError(
                "Resource not found in your company. Check the ID and retry.",
              );
            }

            await client.query(
              `INSERT INTO sales.order_items
                 (org_id, order_id, line_no, product_id, quantity, unit_price)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [
                principal.orgId,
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
            `SELECT orders.order_date::text AS order_date,
                    coalesce(sum(order_items.quantity * order_items.unit_price), 0::numeric)::text AS total
             FROM sales.orders AS orders
             LEFT JOIN sales.order_items AS order_items
               ON order_items.org_id = orders.org_id
              AND order_items.order_id = orders.order_id
             WHERE orders.org_id = $1 AND orders.order_id = $2
             GROUP BY orders.order_date`,
            [principal.orgId, orderId],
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
          if (await getCurrentRole(principal) === null) {
            return forbiddenError(
              "the user is no longer a member of this company.",
            );
          }

          const query = comparisonQueries[question as ComparisonQuestion];
          const from = `${year}-01-01`;
          const until = `${year + 1}-01-01`;
          const [flatResult, normalizedResult] = await forTenant(
            principal,
            async (client) => {
              const flat = await client.query(query.flatSql, [
                from,
                until,
                limit,
              ]);
              const normalized = await client.query(query.normalizedSql, [
                principal.orgId,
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
            normalized_org_id: principal.orgId,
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
          const role = await getCurrentRole(principal);
          if (role !== "admin" && role !== "owner") {
            return forbiddenError(
              "only a company admin can list company members.",
            );
          }

          const result = await env.AUTH_DB.prepare(
            'SELECT "user"."id" AS "userId", "user"."name", "user"."email", "member"."role" FROM "member" JOIN "user" ON "user"."id" = "member"."userId" WHERE "member"."organizationId" = ? ORDER BY "user"."name"',
          ).bind(principal.orgId).all<z.infer<typeof companyMemberSchema>>();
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
      })(request));
    }
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
