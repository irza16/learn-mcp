LIVE URL: https://learn-mcp-step-06.iz1.workers.dev

## Which check catches which bug

- Policy with WITH CHECK (true): caught by the data matrix (an insert for another company succeeds).
- Query outside forTenant: caught by the data matrix (no company is set, so the query returns no rows or the wrong ones).
- Query with no org_id in its WHERE: NOT caught by the matrix, because RLS still hides the other company's rows; caught by the query check, which runs the tool's queries as a role that bypasses RLS.

## Reflection

Learned: Hyperdrive pools Neon connections so Workers don't run it out of connections, and RLS makes the database itself keep companies apart, with USING guarding reads and WITH CHECK guarding writes. I also learned that a passing test can hide a bug: the data matrix passed a query with no org_id filter because RLS covered for it, and only the query check, which bypasses RLS, caught it.

Hard: I had to understand what migrations, bypass and forTenant actually do instead of just pasting prompts, and I hit a Hyperdrive DNS error, a vitest env problem and three AI tool quotas running out mid-step. I got through by fixing one error at a time, verifying with SQL on the dev branch, and switching tools without losing the committed work.

Next: I will add a runtime test that calls every tool with no company set and asserts zero rows, because my bug 2 check is only a static source check, and then learn how multi-tenant auth works properly in step 7.