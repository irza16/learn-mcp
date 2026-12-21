import { env } from "cloudflare:workers";
import { Client } from "pg";
import { tiers, type TenantContext, type Tier } from "../tenant/context";
import { forTenant as runForTenant, type TenantScope } from "./tenant";

// The tenant router is the only module in src/ that touches Hyperdrive
// bindings. Tools receive a transaction-scoped pg Client without knowing or
// checking whether the company is on the shared database or a dedicated one.

export const SHARED_DATABASE_BINDING = "HYPERDRIVE" as const;
export const ENTERPRISE_DATABASE_BINDING = "HYPERDRIVE_ENTERPRISE" as const;

export const databaseBindingNames = [
  SHARED_DATABASE_BINDING,
  ENTERPRISE_DATABASE_BINDING,
] as const;

export type DatabaseBindingName = (typeof databaseBindingNames)[number];

export type TenantRoute = {
  readonly tier: Tier;
  readonly databaseBinding: DatabaseBindingName;
};

export type DatabaseEndpoint = {
  readonly connectionString: string;
};

export type RouterBindings = Record<DatabaseBindingName, DatabaseEndpoint>;

export type PgLikeClient = {
  connect(): Promise<unknown>;
  end(): Promise<void>;
  query<R = Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
};
export type ClientFactory = (connectionString: string) => PgLikeClient;

export type RouterOptions = {
  bindings?: RouterBindings;
  createClient?: ClientFactory;
  lookupRoute?: (orgId: string) => Promise<TenantRoute>;
};

export const DEFAULT_SHARED_ROUTE: TenantRoute = {
  tier: "shared",
  databaseBinding: SHARED_DATABASE_BINDING,
};

// Scoped to the single TenantContext object created for one request, so the
// router does not re-query public.tenants on every tool call in that request
// and holds no cross-request state in memory.
const requestRoutes = new WeakMap<object, TenantRoute>();

export function bindTenantRoute<T extends TenantScope & { readonly tier: Tier }>(
  tenant: T,
  route: TenantRoute,
): T {
  requestRoutes.set(tenant, route);
  return tenant;
}

function getDefaultBindings(): RouterBindings {
  return {
    HYPERDRIVE: env.HYPERDRIVE,
    HYPERDRIVE_ENTERPRISE: env.HYPERDRIVE_ENTERPRISE,
  };
}

const defaultCreateClient: ClientFactory = (connectionString) => {
  const client = new Client({ connectionString });
  client.on("error", () => {
    console.error("Neon Postgres client error.");
  });
  return client;
};

function isDatabaseBindingName(value: string): value is DatabaseBindingName {
  return (databaseBindingNames as readonly string[]).includes(value);
}

export function parseTenantRouteRow(
  row: { tier: string; database_binding: string } | null | undefined,
): TenantRoute {
  if (!row) {
    return DEFAULT_SHARED_ROUTE;
  }

  const tier = row.tier as Tier;
  if (!tiers.includes(tier)) {
    throw new Error(`Unrecognised tenant tier "${row.tier}".`);
  }

  if (!isDatabaseBindingName(row.database_binding)) {
    throw new Error(
      `Unconfigured tenant database binding "${row.database_binding}".`,
    );
  }

  if (tier === "shared" && row.database_binding !== SHARED_DATABASE_BINDING) {
    throw new Error(
      "A shared-tier tenant must use the shared HYPERDRIVE binding.",
    );
  }

  if (tier === "enterprise" && row.database_binding === SHARED_DATABASE_BINDING) {
    throw new Error(
      "An enterprise-tier tenant must use a dedicated database binding, not HYPERDRIVE.",
    );
  }

  return {
    tier,
    databaseBinding: row.database_binding,
  };
}

/**
 * Look up a company's tier and Hyperdrive binding name in public.tenants on
 * the shared registry database, scoped to that company's RLS transaction.
 * Companies without a row default to the shared tier on HYPERDRIVE.
 */
export async function lookupTenantRoute(
  orgId: string,
  options: Pick<RouterOptions, "bindings" | "createClient"> = {},
): Promise<TenantRoute> {
  const bindings = options.bindings ?? getDefaultBindings();
  const createClient = options.createClient ?? defaultCreateClient;
  const sharedEndpoint = bindings[SHARED_DATABASE_BINDING];
  if (!sharedEndpoint?.connectionString) {
    throw new Error("Shared HYPERDRIVE binding is not configured.");
  }

  const client = createClient(sharedEndpoint.connectionString);
  await client.connect();
  try {
    const row = await runForTenant(
      client as Client,
      { orgId },
      async (tx) => {
        const result = await tx.query<{
          tier: string;
          database_binding: string;
        }>(
          `SELECT tier, database_binding
           FROM public.tenants
           WHERE org_id = $1
           LIMIT 1`,
          [orgId],
        );
        return result.rows[0] ?? null;
      },
    );
    return parseTenantRouteRow(row);
  } finally {
    await client.end();
  }
}

export type RoutedContext = Pick<TenantContext, "orgId" | "tier">;

export async function selectTenantEndpoint(
  ctx: RoutedContext,
  options: RouterOptions = {},
): Promise<{ route: TenantRoute; endpoint: DatabaseEndpoint }> {
  const bindings = options.bindings ?? getDefaultBindings();
  const memoized = requestRoutes.get(ctx);

  let route: TenantRoute;
  if (memoized && memoized.tier === ctx.tier) {
    route = memoized;
  } else if (ctx.tier === "shared") {
    route = DEFAULT_SHARED_ROUTE;
  } else if (ctx.tier === "enterprise") {
    const lookup =
      options.lookupRoute ??
      ((orgId: string) =>
        lookupTenantRoute(orgId, {
          bindings,
          createClient: options.createClient,
        }));
    const lookedUp = await lookup(ctx.orgId);
    if (lookedUp.tier !== "enterprise") {
      throw new Error(
        `Tenant "${ctx.orgId}" is not registered on the enterprise tier.`,
      );
    }
    route = lookedUp;
  } else {
    throw new Error(`Unsupported tenant tier "${String(ctx.tier)}".`);
  }

  const endpoint = bindings[route.databaseBinding];
  if (!endpoint?.connectionString) {
    throw new Error(
      `Database binding "${route.databaseBinding}" is not configured.`,
    );
  }

  return { route, endpoint };
}

/**
 * Route a tenant context to its database (shared Hyperdrive + RLS for "shared",
 * dedicated Hyperdrive for "enterprise") and run the callback inside a single
 * tenant-scoped transaction.
 */
export async function forTenant<T>(
  ctx: RoutedContext,
  callback: (client: Client) => Promise<T>,
  options: RouterOptions = {},
): Promise<T> {
  const { endpoint } = await selectTenantEndpoint(ctx, options);
  const createClient = options.createClient ?? defaultCreateClient;
  const client = createClient(endpoint.connectionString);

  await client.connect();
  try {
    return await runForTenant(client as Client, ctx, callback);
  } finally {
    await client.end();
  }
}
