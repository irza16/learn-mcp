# Step 04 Notes: Auth with Better Auth + D1

Live /mcp URL: https://learn-mcp-step-04.iz1.workers.dev/mcp

## What I built
- Notes server from steps 2 and 3, now behind OAuth sign-in.
- Better Auth is the OAuth server inside the same Worker, with the mcp(), jwt() and organization plugins. Users, sessions, companies and members are stored in Cloudflare D1. Notes stay in Workers KV.
- Email/password sign-up with a minimal /sign-in page. A first sign-up creates a personal company, and the user becomes its owner.
- /mcp is protected with requireMcpAuth. A missing or invalid token returns 401 with a WWW-Authenticate header pointing to the protected-resource metadata. The token's signature, issuer, audience and expiry are checked.
- userId and orgId come from the verified token, never from tool arguments. The role is looked up in D1 on every call.
- Notes keys are org:<orgId>:user:<userId>:note:<noteId>, and listing only uses the caller's prefix.
- list_company_members is admin/owner only. A member gets a 403-style denial.

## Decisions
- DCR only, no CIMD. I couldn't guarantee a safe metadata fetcher on Workers (SSRF and redirect protection), so I used the fallback the step allows.
- SSO and Enterprise-Managed Authorization deferred (optional).
- No email verification (no email provider on my free stack). Any email works for sign-up.
- No invite flow. Every sign-up creates its own company, so the member role is proven by tests, not by a live demo.

## Tests
13 tests pass: missing token (401 + challenge), wrong audience, expired token, user isolation, non-member of the token's org is denied with KV untouched, and member vs admin on the admin tool.

## Proof
- claude.png: signed in, Claude listing my notes and company member.
- claude2.png: a second account (incognito, separate sign-up) sees only its own note, so tenants are isolated.
- ChatGPT: not tested. I ran out of time, so I tested only in Claude.

## Reflection
- Learned: Sign-in is a flow (401, discovery, login, authorization code, token), and the server must take the user and company from the verified token, never from what the model sends. KV stores the notes, D1 stores who people are, and the role is checked on every call.
- Hard: Claude hit a 404 at /sign-in because Better Auth gave me the API but no login page, and the first secret was too short so requests returned 500. I read the errors, had the page built and the secret replaced, and then fixed the list tools, which returned only a count.
- Next: Step 5 (Neon and relational databases), plus an invite flow so I can demo a real member, and the ChatGPT test when I have time.