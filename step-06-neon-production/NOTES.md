Live `/mcp` URL: <add deployed https://learn-mcp-step-06...workers.dev/mcp URL after deploy>

## Which check catches which bug

| Planted bug | Data matrix (`tests/matrix.test.ts`) | Query check (`tests/query-check.test.ts`) | Why |
| --- | --- | --- | --- |
| Policy with `WITH CHECK (true)` | **Catches it (fails)** | Passes | The matrix runs as the `connector` role (`NOBYPASSRLS`) via `forTenant` for company A and attempts to insert/move rows with `org_id = orgB`. With `WITH CHECK (true)`, Postgres allows the cross-tenant write instead of rejecting it with `42501`. The query check only checks explicit `org_id` filters in `SELECT` queries. |
| Tool query running outside `forTenant` | **Catches it (fails)** | Passes | The matrix asserts that every tool query in `src/` runs inside `forTenant(...)` (which sets transaction-local `app.tenant_id`), and confirms queries without `forTenant` fail closed or inherit stale session settings. The query check tests the SQL strings themselves, not whether `forTenant` wraps the call. |
| Tool query missing `org_id` in `WHERE` | **Misses it (passes)** | **Catches it (fails)** | The matrix connects as `connector`, so Postgres RLS (`USING (org_id = current_setting('app.tenant_id', true))`) still hides company B's rows even when the SQL `WHERE` clause omits `org_id`. `query-check.test.ts` runs each tool's queries as `OWNER_DEV_URL` (`rolbypassrls = true`, bypassing RLS) and statically checks business SQL strings, so company B's rows leak immediately when `org_id = $1` is missing. |

## Reflection

- What I learned:
- What was hard and how I got past it:
- What I will learn next on my own:
