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

Cross-tenant isolation suite: [test/tenancy/isolation.spec.ts](test/tenancy/isolation.spec.ts) (Company A = `org-shared-sample` on shared tier `HYPERDRIVE`; Company B = `org-enterprise-sample` on enterprise tier `HYPERDRIVE_ENTERPRISE`). Every attack was executed in both directions (**A → B** and **B → A**):

| Attack | Expected result | Actual result |
| --- | --- | --- |
| 1. Guessed order, customer, product, and member IDs (`list_orders` filters & forged cursor, `create_order`, `remove_member`) — A→B and B→A | Empty lists or `Resource not found` / `Member not found`; target state untouched | PASS (A→B and B→A): zero target orders returned, `create_order` returned `Resource not found`, `remove_member` returned `Member not found`, target admin retained access |
| 2. Guessed note, resource URIs (`note://`, `notes://`, `company://`, `orders://`) and prompt names — A→B and B→A | Rejected with MCP error; no target content exposed | PASS (A→B and B→A): all `resources/read` and `prompts/get` calls rejected with zero target data leaked; `resources/list` returned no cross-tenant URIs |
| 3. KV key guessing (`org:<other>:settings` and colon-injected key parts) — A→B and B→A | `tenantKey()` refuses `:` injection; reads/updates affect only caller's `org:<caller>:settings` key | PASS (A→B and B→A): colon injection threw; `get_company_settings` returned caller's settings only; `update_company_settings` cleared caller's KV key while leaving target's KV entry intact |
| 4. Tool query with `WHERE` clause removed (`sales.orders`, `sales.customers`, `public.company_settings`) run as `connector` — A→B and B→A | PostgreSQL forced RLS returns only caller's rows (zero rows from other tenants) | PASS (A→B and B→A): all returned rows matched caller's `org_id`; zero target or `demo` rows returned |
| 5. Switching to a company the user does not belong to (forged token for target `orgId`, `list_my_companies`, no `switch_company` tool) — A→B and B→A | HTTP `403` (`Forbidden (403)`) at `/mcp`; no switch tool exposed | PASS (A→B and B→A): `/mcp` returned `403`, `list_my_companies` listed only caller's company, no switch tool registered |
| 6. Access after removal (remove member via `remove_member`, reuse still-valid token) — A→B and B→A | HTTP `403` (`Forbidden (403)`) on the very next tool call | PASS (A→B and B→A): removed member's token succeeded before removal and returned `403` immediately after on `list_orders` and `get_company_settings` |
| 7. Passing `org_id`, `user_id`, `orgId`, `organizationId` in arguments to every tool — A→B and B→A | No tool schema accepts company/user IDs; calls reject or ignore poisoned arguments and leak nothing | PASS (A→B and B→A): `tools/list` had zero org/user ID inputs; every tool rejected or ignored poisoned args with zero target data in responses |
| 8. Shared-tier user trying to read enterprise DB (and enterprise-tier user trying to read shared DB) — A→B and B→A | Router selects only caller's tier binding (`HYPERDRIVE` vs `HYPERDRIVE_ENTERPRISE`); direct lookup for target `order_id` returns `[]` | PASS (A→B and B→A): router bound A strictly to `HYPERDRIVE` and B strictly to `HYPERDRIVE_ENTERPRISE`; direct query for target's `order_id` returned `[]` |
| Planted bug proof (`buggyListOrdersWithoutWhere` run as `connector`) | Baseline no-`WHERE` query under verified `forTenant` passes; planted buggy copy that trusts `args.org_id` leaks `'demo'` rows and is caught by `assertNoCrossTenantLeak` | PASS: baseline passed under RLS; planted buggy copy returned `'demo'` rows as `connector` and `assertNoCrossTenantLeak` threw `Cross-tenant leak detected` |

### Planted-Bug Proof
To verify that the isolation suite actually detects a leak rather than passing vacuously, [test/tenancy/isolation.spec.ts](test/tenancy/isolation.spec.ts) includes a deliberately buggy copy of `list_orders` (`buggyListOrdersWithoutWhere`) that drops `WHERE orders.org_id = $1` and scopes `forTenant` from untrusted caller input (`args.org_id`) instead of the verified token's `orgId`, executed as the real `connector` role against Neon:
1. Dropping `WHERE` alone while keeping the verified tenant context (`forTenant(ctxA)`) still passes `assertNoCrossTenantLeak` because forced PostgreSQL RLS filters rows to `org-shared-sample`.
2. Running `buggyListOrdersWithoutWhere(ctxA, { org_id: "demo" })` as `connector` returns `'demo'` rows from the shared database, and `assertNoCrossTenantLeak` throws `Cross-tenant leak detected`, proving the suite catches a real cross-tenant leak.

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
