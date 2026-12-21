# Multi-Tenancy Architecture (`step-07-multi-tenancy`)

## 1. Isolation Models Comparison

| Dimension | Shared Schema + RLS (Pool) | Schema per Tenant (Bridge) | Database per Tenant (Silo) |
| --- | --- | --- | --- |
| **Isolation** | Logical isolation via `org_id` column and PostgreSQL Row-Level Security (`USING` / `WITH CHECK` on `current_setting('app.tenant_id', true)`). | Schema-level namespace separation (`tenant_<id>.orders`); shared Postgres instance and connection pool. | Physical/database-level isolation; each enterprise tenant has its own dedicated Neon database. |
| **Cost** | Lowest: all pool tenants share one database, compute, and Hyperdrive config. | Moderate: one Postgres instance, but catalog metadata and connection/schema overhead grow with tenant count. | Highest: dedicated database (and Hyperdrive config) per enterprise tenant. |
| **Migrations** | Single migration run updates all pool tenants at once. | Must iterate and apply migrations across every tenant schema; partial failures require tracking. | Must iterate and apply migrations across the shared pool database and every dedicated tenant database. |
| **Noisy Neighbours** | Shared compute/IOPS; one heavy query can affect other pool tenants unless bounded. | Still shares instance CPU, memory, and IOPS across all schemas. | Best protection: dedicated database compute/storage can be scaled or isolated per tenant. |
| **Backups** | Single backup/restore covers all pool tenants; per-tenant point-in-time restore requires row-level export/re-import. | Single instance backup; per-schema restore is possible via `pg_restore --schema`. | Independent backup, retention, and point-in-time restore per enterprise tenant. |
| **Compliance** | Meets standard SaaS isolation when RLS is forced and the connector role lacks `BYPASSRLS`. | Stronger separation for audits that require distinct object namespaces, though still on shared hardware/DB. | Meets strict enterprise/regulatory requirements (data residency, dedicated encryption/backups, contractual isolation). |

## 2. Decision

- **Default (pool tier):** Shared schema + PostgreSQL Row-Level Security (RLS) on Neon for most companies.
- **Enterprise tier:** Dedicated Neon database for `"enterprise"` tier companies.
- **Single tenant router:** Both tiers sit behind one tenant router/helper so MCP tools, resources, and prompts never know or branch on which tier a company uses.

## 3. Rules

1. **Token-derived identity:** The company (`orgId`), user (`userId`), role, and tier come only from the verified OAuth/JWT token and server-side lookup — never from tool, resource, or prompt input.
2. **Per-request database re-check:** Membership and role are re-checked against `AUTH_DB` (`member` table) on every request, so removing or demoting a user takes effect on the very next call.
3. **No tenant/user parameters:** No MCP tool, resource, or prompt ever accepts `org_id` or `user_id` as an input parameter.

## 4. Invitation Limit

- This server sends no email.
- Admins create invitations with `invite_member` (written through Better Auth's database adapter inside the tenant context) and share the `/invitations/<id>` link out of band.
- An organization invitation can only be accepted on `/invitations/<id>` by a signed-in user whose **verified email address** (`emailVerified = true`) matches the email on the invitation.

## 5. Test Results

<!-- Populate after running unit, database, and cross-tenant isolation tests. -->

## 6. Code Scan Checklist: Company Data Touchpoints

Scanned `step-07-multi-tenancy/src/` (no code modified):

### Tools (`src/index.ts`)
- [ ] `describe_schema` (`src/index.ts:426-458`): re-checks `getCurrentRole(principal)` and queries schema metadata inside `forTenant(principal, ...)`. Takes no `org_id`/`user_id` input.
- [ ] `answer_business_question` (`src/index.ts:460-499`): re-checks `getCurrentRole(principal)` and passes `principal.orgId` inside `forTenant(principal, ...)`. Takes no `org_id`/`user_id` input.
- [ ] `list_orders` (`src/index.ts:501-568`): re-checks `getCurrentRole(principal)` and passes `principal.orgId` inside `forTenant(principal, ...)`. Takes no `org_id`/`user_id` input.
- [ ] `get_sales_summary` (`src/index.ts:570-644`): re-checks `getCurrentRole(principal)` and passes `principal.orgId` inside `forTenant(principal, ...)`. Takes no `org_id`/`user_id` input.
- [ ] `create_order` (`src/index.ts:646-756`): re-checks `getCurrentRole(principal)` and inserts/reads order + items scoped to `principal.orgId` inside `forTenant(principal, ...)`. Takes no `org_id`/`user_id` input.
- [ ] `compare_designs` (`src/index.ts:758-817`): re-checks `getCurrentRole(principal)`; queries normalized tables scoped to `principal.orgId` inside `forTenant(principal, ...)` and returns `normalized_org_id: principal.orgId`. *(Note: also queries the unscoped flat staging table `flatSql`.)*
- [ ] `list_company_members` (`src/index.ts:819-853`): re-checks `getCurrentRole(principal)` (`"admin"` or `"owner"`) and queries `env.AUTH_DB` (`member` + `user`) filtered by `principal.orgId`.
- [ ] *(Unregistered)* `registerBadNotesTool` (`src/badly-designed-tool.ts:5-19`): kept separate from `src/index.ts` and never registered on the live server.

### Resources
- [ ] None registered in `src/` yet.

### Prompts
- [ ] None registered in `src/` yet.

### KV
- [ ] No KV binding or KV reads/writes in `src/` yet (when added, keys must be prefixed with `org:<orgId>:...`).

### Logs (`console.error`)
- [ ] `src/index.ts:400` (`"Authentication request failed."`): static message, no company/user data.
- [ ] `src/index.ts:414` (`"MCP data request failed."`): static message, no company/user data.
- [ ] `src/index.ts:750` (`"Could not create sales order."`): static message, no company/user data.
- [ ] `src/db/client.ts:13`: static error message, no company/user data.
- [ ] `src/db/tenant.ts:25` (`"Could not roll back tenant transaction."`): static message, no company/user data.
- [ ] *(To add in step 7)* Include structured tenant context (`orgId`, `userId`, `requestId`) in logs where appropriate without leaking secrets or cross-tenant data.

### Auth & Tenant Plumbing (Supporting Touchpoints)
- [ ] `/mcp` auth gate (`src/index.ts:877-907`): extracts `claims.sub` (`userId`) and `claims.orgId` (`orgId`) from the verified access token into `authInfo.extra`.
- [ ] `getPrincipal` & `getCurrentRole` (`src/index.ts:355-376`): reads `principal` from `authInfo.extra` and re-checks `member.role` in `env.AUTH_DB`.
- [ ] `forTenant` (`src/db/tenant.ts:7-29`, wrapped by `src/db/client.ts`): opens a transaction and sets `app.tenant_id` via `set_config('app.tenant_id', $1, true)` to `ctx.orgId`.
