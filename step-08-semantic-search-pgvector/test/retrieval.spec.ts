import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import authMigration from "../migrations/0001_auth.sql?raw";
import { createWorkerAuth } from "../src/auth";
import { AUTH_ISSUER_URL, MCP_RESOURCE_URL } from "../src/auth-urls";
import { deterministicTestEmbed, formatVectorLiteral } from "../src/embeddings";

const TEST_AUTH_SECRET = "test-only-secret-with-at-least-32-characters";
const runId = crypto.randomUUID();
const orgA = `retrieval-org-a-${runId}`;
const orgB = `retrieval-org-b-${runId}`;
const userA = `retrieval-user-a-${runId}`;
const adminA = `retrieval-admin-a-${runId}`;
const ownerA = `retrieval-owner-a-${runId}`;
const userB = `retrieval-user-b-${runId}`;
const adminB = `retrieval-admin-b-${runId}`;

let tokenA: string;
let adminTokenA: string;
let ownerTokenA: string;
let tokenB: string;
let adminTokenB: string;
let dbClient: Client | undefined;

type ToolCallResult = {
  result?: {
    content?: { text?: string }[];
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    tools?: {
      name: string;
      description?: string;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
      };
    }[];
  };
  error?: { message?: string };
};

async function createAccessToken(userId: string, orgId: string) {
  const auth = createWorkerAuth(env.AUTH_DB, TEST_AUTH_SECRET);
  const result = await auth.api.signJWT({
    body: {
      payload: {
        sub: userId,
        orgId,
        iss: AUTH_ISSUER_URL,
        aud: MCP_RESOURCE_URL,
        azp: "retrieval-test",
        scope: "mcp:tools",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
    },
  });
  return result.token;
}

async function addMembership(
  orgId: string,
  userId: string,
  label: string,
  role: "member" | "admin" | "owner" = "member",
  createOrg = true,
) {
  if (createOrg) {
    await env.AUTH_DB.prepare(
      'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, CURRENT_TIMESTAMP)',
    )
      .bind(orgId, `Retrieval Org ${label}`, `retrieval-${label}-${runId}`)
      .run();
  }
  await env.AUTH_DB.prepare(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
  )
    .bind(userId, `Retrieval User ${label}`, `retrieval-${label}-${runId}@example.test`)
    .run();
  await env.AUTH_DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)',
  )
    .bind(`member-${label}-${runId}`, orgId, userId, role)
    .run();
}

async function withConnectorTenant<T>(
  orgId: string,
  callback: (client: Client) => Promise<T>,
): Promise<T> {
  if (!dbClient) throw new Error("Database client is not connected.");
  await dbClient.query("BEGIN");
  try {
    await dbClient.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await callback(dbClient);
    await dbClient.query("COMMIT");
    return result;
  } catch (error) {
    await dbClient.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function callMcp(
  method: string,
  params: Record<string, unknown>,
  token: string,
): Promise<ToolCallResult> {
  const response = await exports.default!.fetch(
    new Request("https://worker.test/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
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
  expect(response.status, await response.clone().text()).toBe(200);
  const text = await response.text();
  const dataLine = text
    .split(/\r?\n/)
    .find((line) => line.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice(6) : text) as ToolCallResult;
}

function callTool(
  name: string,
  args: Record<string, unknown>,
  token: string,
) {
  return callMcp("tools/call", { name, arguments: args }, token);
}

async function seedCompanyPoliciesAndProducts(
  orgId: string,
  opts: {
    docId: string;
    title: string;
    rules: string[];
    categoryId: string;
    categoryName: string;
    productId: string;
    productName: string;
    productDescription: string;
    unitPrice: string;
  },
) {
  await withConnectorTenant(orgId, async (client) => {
    await client.query(
      `INSERT INTO public.policy_documents (org_id, document_id, title)
       VALUES ($1, $2, $3)`,
      [orgId, opts.docId, opts.title],
    );
    for (let i = 0; i < opts.rules.length; i++) {
      const vec = formatVectorLiteral(deterministicTestEmbed(opts.rules[i]));
      await client.query(
        `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
         VALUES ($1, $2, $3, $4, $5::vector)`,
        [orgId, opts.docId, i + 1, opts.rules[i], vec],
      );
    }

    await client.query(
      `INSERT INTO sales.categories (org_id, category_id, name)
       VALUES ($1, $2, $3)`,
      [orgId, opts.categoryId, opts.categoryName],
    );
    const prodVec = formatVectorLiteral(
      deterministicTestEmbed(`${opts.productName}: ${opts.productDescription}`),
    );
    await client.query(
      `INSERT INTO sales.products (
         org_id, product_id, category_id, name, unit_price, description, description_embedding
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::vector)`,
      [
        orgId,
        opts.productId,
        opts.categoryId,
        opts.productName,
        opts.unitPrice,
        opts.productDescription,
        prodVec,
      ],
    );
  });
}

async function cleanupOrg(orgId: string) {
  if (!dbClient) return;
  await withConnectorTenant(orgId, async (client) => {
    await client.query("DELETE FROM public.policy_passages WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM public.policy_documents WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM sales.products WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM sales.categories WHERE org_id = $1", [orgId]);
  });
}

beforeAll(async () => {
  await env.AUTH_DB.exec(authMigration);
  await addMembership(orgA, userA, "a", "member", true);
  await addMembership(orgA, adminA, "a-admin", "admin", false);
  await addMembership(orgA, ownerA, "a-owner", "owner", false);
  await addMembership(orgB, userB, "b", "member", true);
  await addMembership(orgB, adminB, "b-admin", "admin", false);
  tokenA = await createAccessToken(userA, orgA);
  adminTokenA = await createAccessToken(adminA, orgA);
  ownerTokenA = await createAccessToken(ownerA, orgA);
  tokenB = await createAccessToken(userB, orgB);
  adminTokenB = await createAccessToken(adminB, orgB);

  dbClient = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  dbClient.on("error", () => {
    console.error("Retrieval test Postgres client error.");
  });
  await dbClient.connect();

  await seedCompanyPoliciesAndProducts(orgA, {
    docId: "discounts.md",
    title: "Discounts Policy",
    rules: [
      "Sales representatives may approve discounts up to 8 percent on standard orders.",
      "New customers are capped at a 5 percent introductory discount on first three orders.",
      "Clearance stock cannot receive any additional percentage markdown.",
      "Bulk carton rebates require written approval from the warehouse director.",
    ],
    categoryId: `cat-a-${runId}`,
    categoryName: "Packaging",
    productId: `prod-a-${runId}`,
    productName: "Heavy-Duty Pallet Wrap",
    productDescription:
      "Stretch film roll for securing stacked warehouse freight pallets during transit.",
    unitPrice: "45.00",
  });

  await seedCompanyPoliciesAndProducts(orgB, {
    docId: "cryogenic-returns.md",
    title: "Cryogenic Returns Policy",
    rules: [
      "Cryogenic vaccine flasks failing cold validation are replaced by helicopter courier within 6 hours.",
      "Quantum cold-chain loggers carry a 90 day unconditional replacement warranty.",
    ],
    categoryId: `cat-b-${runId}`,
    categoryName: "Cold Chain",
    productId: `prod-b-${runId}`,
    productName: "Medical Vaccine Cooler",
    productDescription:
      "Insulated cold storage container engineered for keeping vaccines cold during clinical transport.",
    unitPrice: "320.00",
  });
});

afterAll(async () => {
  try {
    await cleanupOrg(orgA);
    await cleanupOrg(orgB);
  } finally {
    await dbClient?.end();
  }
});

describe("semantic retrieval tools (connector role + forced RLS)", () => {
  it("runs database queries strictly as the non-bypass connector role", async () => {
    const identity = await withConnectorTenant(orgA, (client) =>
      client.query<{ current_user: string }>("SELECT current_user"),
    );
    expect(identity.rows[0]?.current_user).toBe("connector");
  });

  it("exposes read-only annotations and citation instructions on both tools", async () => {
    const response = await callMcp("tools/list", {}, tokenA);
    const tools = response.result?.tools ?? [];

    const policyTool = tools.find((t) => t.name === "search_sales_policy");
    expect(policyTool?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(policyTool?.description?.toLowerCase()).toContain("cite");

    const productTool = tools.find((t) => t.name === "find_products");
    expect(productTool?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(productTool?.description?.toLowerCase()).toContain("cite");
  });

  it("returns up to 3 cited passages with document, line, and similarity (1 - cosine distance)", async () => {
    const response = await callTool(
      "search_sales_policy",
      { question: "What discount limit applies to new customers?" },
      tokenA,
    );
    expect(response.result?.isError).not.toBe(true);

    const sc = response.result?.structuredContent as {
      abstained: boolean;
      threshold: number;
      message: string;
      passages: {
        document: string;
        title: string;
        line: number;
        content: string;
        similarity: number;
      }[];
    };

    expect(sc.abstained).toBe(false);
    expect(sc.passages.length).toBeGreaterThanOrEqual(1);
    expect(sc.passages.length).toBeLessThanOrEqual(3);
    expect(sc.passages[0]).toMatchObject({
      document: "discounts.md",
      line: 2,
    });
    expect(sc.passages[0].similarity).toBeGreaterThanOrEqual(sc.threshold);
    expect(sc.passages[0].similarity).toBeLessThanOrEqual(1);
  });

  it("abstains below the threshold with no passages and a plain message", async () => {
    const response = await callTool(
      "search_sales_policy",
      { question: "What is our pet bereavement leave policy for office goldfish?" },
      tokenA,
    );
    expect(response.result?.isError).not.toBe(true);

    const sc = response.result?.structuredContent as {
      abstained: boolean;
      passages: unknown[];
      message: string;
    };

    expect(sc.abstained).toBe(true);
    expect(sc.passages).toEqual([]);
    expect(sc.message.toLowerCase()).toContain("do not cover");
  });

  it("never returns another company's policy passage as the connector role (even for exact text)", async () => {
    const companyBQuery =
      "Cryogenic vaccine flasks failing cold validation helicopter courier replacement";

    // Company A asks for Company B's exact unique policy wording: must abstain and leak zero rows.
    const asCompanyA = await callTool(
      "search_sales_policy",
      { question: companyBQuery },
      tokenA,
    );
    expect(asCompanyA.result?.isError).not.toBe(true);
    const scA = asCompanyA.result?.structuredContent as {
      abstained: boolean;
      passages: { document: string; content: string }[];
    };
    expect(scA.abstained).toBe(true);
    expect(scA.passages).toEqual([]);
    expect(JSON.stringify(asCompanyA)).not.toContain("cryogenic-returns.md");
    expect(JSON.stringify(asCompanyA)).not.toContain("helicopter courier");

    // Company B asking the exact same question receives its own passage with document and line.
    const asCompanyB = await callTool(
      "search_sales_policy",
      { question: companyBQuery },
      tokenB,
    );
    expect(asCompanyB.result?.isError).not.toBe(true);
    const scB = asCompanyB.result?.structuredContent as {
      abstained: boolean;
      passages: { document: string; line: number; content: string }[];
    };
    expect(scB.abstained).toBe(false);
    expect(scB.passages[0]).toMatchObject({
      document: "cryogenic-returns.md",
      line: 1,
    });

    // Defense-in-depth proof: even a raw SELECT without WHERE as connector under orgA's RLS never sees orgB.
    const rawAsConnector = await withConnectorTenant(orgA, (client) =>
      client.query<{ org_id: string; document_id: string }>(
        "SELECT org_id, document_id FROM public.policy_passages",
      ),
    );
    expect(rawAsConnector.rows.length).toBe(4);
    expect(rawAsConnector.rows.every((r) => r.org_id === orgA)).toBe(true);
    expect(rawAsConnector.rows.some((r) => r.document_id === "cryogenic-returns.md")).toBe(
      false,
    );
  });

  it("rejects untrusted org_id arguments on search_sales_policy and find_products", async () => {
    const policyRes = await callTool(
      "search_sales_policy",
      { question: "discount limit", org_id: orgB },
      tokenA,
    );
    expect(policyRes.result?.isError || policyRes.error).toBeTruthy();

    const productRes = await callTool(
      "find_products",
      { query: "vaccines cold storage", org_id: orgB },
      tokenA,
    );
    expect(productRes.result?.isError || productRes.error).toBeTruthy();
  });

  it("finds products by meaning for the signed-in company only and never exposes description_embedding", async () => {
    const resB = await callTool(
      "find_products",
      { query: "container for keeping vaccines cold during transport" },
      tokenB,
    );
    expect(resB.result?.isError).not.toBe(true);

    const scB = resB.result?.structuredContent as {
      products: Record<string, unknown>[];
    };
    expect(scB.products).toHaveLength(1);
    expect(scB.products[0]).toMatchObject({
      product_id: `prod-b-${runId}`,
      name: "Medical Vaccine Cooler",
    });
    expect("description_embedding" in scB.products[0]).toBe(false);

    // Company A searching for vaccines never receives Company B's vaccine cooler.
    const resA = await callTool(
      "find_products",
      { query: "container for keeping vaccines cold during transport" },
      tokenA,
    );
    expect(resA.result?.isError).not.toBe(true);
    const scA = resA.result?.structuredContent as {
      products: { product_id: string }[];
    };
    expect(scA.products.every((p) => p.product_id !== `prod-b-${runId}`)).toBe(true);
    expect(JSON.stringify(resA)).not.toContain("Medical Vaccine Cooler");
  });
});

describe("add_policy_document (admin-only atomic replacement)", () => {
  it("sets non-read-only, destructive annotations on add_policy_document", async () => {
    const response = await callMcp("tools/list", {}, adminTokenA);
    const tool = (response.result?.tools ?? []).find(
      (t) => t.name === "add_policy_document",
    );
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("rejects members with a clear 403 error and allows both admin and owner", async () => {
    const asMember = await callTool(
      "add_policy_document",
      {
        document_id: "member-attempt.md",
        title: "Member Attempt",
        content: "1. Members should not be allowed to upload policy documents.",
      },
      tokenA,
    );
    expect(asMember.result?.isError).toBe(true);
    expect(asMember.result?.content?.[0]?.text).toContain("403");

    // Verify nothing was written to the database.
    const rows = await withConnectorTenant(orgA, (client) =>
      client.query(
        "SELECT document_id FROM public.policy_documents WHERE org_id = $1 AND document_id = $2",
        [orgA, "member-attempt.md"],
      ),
    );
    expect(rows.rows).toHaveLength(0);

    // Both admin and owner are treated as admins and succeed.
    const asOwner = await callTool(
      "add_policy_document",
      {
        document_id: "owner-upload.md",
        title: "Owner Policy",
        content: "1. Owners can publish approved company warranty rules.",
      },
      ownerTokenA,
    );
    expect(asOwner.result?.isError).not.toBe(true);
    expect(asOwner.result?.structuredContent).toMatchObject({
      document_id: "owner-upload.md",
      passage_count: 1,
    });
  });

  it("returns clear errors for oversized documents without modifying existing rows", async () => {
    const tooManyChars = await callTool(
      "add_policy_document",
      {
        document_id: "discounts.md",
        title: "Oversized",
        content: "A".repeat(20_001),
      },
      adminTokenA,
    );
    expect(tooManyChars.result?.isError).toBe(true);
    expect(tooManyChars.result?.content?.[0]?.text?.toLowerCase()).toContain("too large");

    const tooManyRules = await callTool(
      "add_policy_document",
      {
        document_id: "discounts.md",
        title: "Too Many Rules",
        content: Array.from({ length: 51 }, (_, i) => `${i + 1}. Rule number ${i + 1}.`).join("\n"),
      },
      adminTokenA,
    );
    expect(tooManyRules.result?.isError).toBe(true);
    expect(tooManyRules.result?.content?.[0]?.text?.toLowerCase()).toContain("too many rules");

    // Existing discounts.md for orgA still has its original 4 passages.
    const countRes = await withConnectorTenant(orgA, (client) =>
      client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
        [orgA, "discounts.md"],
      ),
    );
    expect(Number(countRes.rows[0]?.count)).toBe(4);
  });

  it("replaces a document atomically leaving no old lines, while another company's same document_id stays untouched", async () => {
    // First give orgB its own discounts.md with the exact same document_id.
    const orgBUpload = await callTool(
      "add_policy_document",
      {
        document_id: "discounts.md",
        title: "Org B Discounts",
        content: [
          "1. Org B enterprise accounts receive up to 22 percent volume rebates.",
          "2. Org B cold-chain orders qualify for seasonal loyalty credits.",
          "3. Org B annual agreements include free depot calibration.",
        ].join("\n"),
      },
      adminTokenB,
    );
    expect(orgBUpload.result?.isError).not.toBe(true);

    // Now orgA replaces its own discounts.md (originally 4 lines) with a 2-line version.
    const orgAReplace = await callTool(
      "add_policy_document",
      {
        document_id: "discounts.md",
        title: "Org A Discounts v2",
        content: [
          "1. Standard wholesale orders qualify for up to 6 percent discount.",
          "2. Repeat seasonal buyers receive an 11 percent loyalty markdown.",
        ].join("\n"),
      },
      adminTokenA,
    );
    expect(orgAReplace.result?.isError).not.toBe(true);
    expect(orgAReplace.result?.structuredContent).toMatchObject({
      document_id: "discounts.md",
      title: "Org A Discounts v2",
      passage_count: 2,
      replaced_previous: true,
    });

    // Org A has ONLY the 2 new lines (old lines 3 and 4 are gone).
    const orgAPassages = await withConnectorTenant(orgA, (client) =>
      client.query<{ line: number; content: string }>(
        "SELECT line, content FROM public.policy_passages WHERE org_id = $1 AND document_id = $2 ORDER BY line",
        [orgA, "discounts.md"],
      ),
    );
    expect(orgAPassages.rows).toHaveLength(2);
    expect(orgAPassages.rows.map((r) => r.line)).toEqual([1, 2]);
    expect(orgAPassages.rows.some((r) => r.content.includes("Bulk carton rebates"))).toBe(false);

    // Org B's discounts.md (same document_id) is completely untouched.
    const orgBPassages = await withConnectorTenant(orgB, (client) =>
      client.query<{ line: number; content: string }>(
        "SELECT line, content FROM public.policy_passages WHERE org_id = $1 AND document_id = $2 ORDER BY line",
        [orgB, "discounts.md"],
      ),
    );
    expect(orgBPassages.rows).toHaveLength(3);
    expect(orgBPassages.rows[0]?.content).toContain("22 percent volume rebates");
  });

  it("keeps the previous version intact when an upload fails before or inside the replacement transaction", async () => {
    // 1. Mid-transaction failure: DELETE followed by an invalid INSERT (line = 0 violates CHECK line > 0)
    //    must roll back so the previous version of discounts.md stays intact.
    await expect(
      withConnectorTenant(orgA, async (client) => {
        await client.query(
          "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
          [orgA, "discounts.md"],
        );
        const vec = formatVectorLiteral(deterministicTestEmbed("bad line rule"));
        await client.query(
          "INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, 0, $3, $4::vector)",
          [orgA, "discounts.md", "bad line rule", vec],
        );
      }),
    ).rejects.toThrow();

    // 2. Tool-level validation failure on an existing document (blank content) also preserves v2.
    const blankFail = await callTool(
      "add_policy_document",
      {
        document_id: "discounts.md",
        title: "Empty Replacement",
        content: "   \n  \n",
      },
      adminTokenA,
    );
    expect(blankFail.result?.isError).toBe(true);

    const stillIntact = await withConnectorTenant(orgA, (client) =>
      client.query<{ line: number; content: string }>(
        "SELECT line, content FROM public.policy_passages WHERE org_id = $1 AND document_id = $2 ORDER BY line",
        [orgA, "discounts.md"],
      ),
    );
    expect(stillIntact.rows).toHaveLength(2);
    expect(stillIntact.rows[0]?.content).toContain("6 percent discount");
  });
});
