https://learn-mcp-step-07.iz1.workers.dev/mcp

# Step 07 Notes: Multi-Tenant MCP Server

## What I built
- Tenant module: resolves { orgId, userId, role, tier, requestId } once per request from the verified token, and re-checks membership and role in the database on every call. A removed member or demoted admin is refused on the next call.
- Tenant router: shared-tier companies use the shared Hyperdrive config with RLS (company set for one transaction only); the enterprise company uses its own Hyperdrive config and its own Neon database. Tools never see the tier.
- Helpers: tenantKey, tenantObjectName and the TenantEnvelope type, for KV keys, Durable Objects and later background work.
- Company tools: list_my_companies, get_company_settings, update_company_settings (admin only, cached in KV), invite_member and remove_member (admin only), plus a company picker at sign-in.
- Cross-tenant suite in test/tenancy/ with a shared and an enterprise company, a planted-bug test, and results in TENANCY.md.

## Key ideas
- The company comes from the verified token, never from tool input. No tool takes org_id or user_id.
- Membership decides which company's data a call can touch; the role decides what it can do there.
- RLS is the last wall: even a tool with its WHERE clause removed returns nothing.
- Keys, caches and background messages must carry the company too, or they leak.
- A test that has never failed proves nothing, so I planted a bug to show the suite catches leaks.

## Problems I hit
- The connector tests were really running as the owner role, because CONNECTOR_DEV_URL had the owner login. The owner bypasses RLS, so six tests failed until I fixed the URL.
- The migration tracker was out of sync after branching from step 6 (061 and 062 were applied but not recorded).
- The enterprise tests threw "socket has been closed" from pg-cloudflare; fixed with a strict listener, not by hiding errors.
- Windows: cmd vs PowerShell, the npx execution policy, and `cf` syntax differing from Wrangler (cf d1 query, hyperdrive flags).

## Reflection
I learned that multi-tenancy is a whole-server design: one tenant context from the token, a router that hides the database choice, and RLS as the last wall, all proven by tests that try to break in.
The hardest part was the connector tests failing because the connector URL secretly used the owner login, and I got past it by checking the role with SQL, finding the real cause and fixing the connection string.
Next I will learn how background work (queues, workflows, events) re-checks the company using the tenant envelope, and try the optional per-company SSO.