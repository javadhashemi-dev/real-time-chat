# Security

A security-focused walkthrough of the authentication and messaging system, including what is intentionally *not* implemented and why.

## Authentication

### Password hashing (scrypt)

`AuthService.hashPassword` uses Node's built-in `crypto.scrypt` with a 16-byte random salt and a 64-byte derived key, stored as `scrypt:<salt-hex>:<hash-hex>`. Verification re-derives with the stored salt and compares with `timingSafeEqual` (constant-time) — a wrong-length or tampered hash fails fast. There is no bcrypt dependency; scrypt is memory-hard, built into Node, and needs no native module.

### Token design

Tokens are HMAC-signed JWTs (`@nestjs/jwt`) containing `sub` (userId), `email`, and a `jti` (a `randomUUID`). The signing secret comes from `JWT_SECRET`; the code falls back to `dev-secret-change-in-production` so the repo runs out of the box, and `.env.example` marks the variable as mandatory to change in production.

Sessions are **not** in the token: `chat:session:<jti>` → userId lives in Redis with a TTL equal to the token lifetime (ADR-003). Consequences:

- **Logout is immediate.** `POST /api/auth/logout` deletes the key; the token is rejected from then on, before its cryptographic expiry.
- **Expiry is automatic.** Redis drops the key when the token would expire.
- **User deletion sticks.** `validateJwtPayload` requires the user row to still exist, so a deleted account's tokens stop working even if the session key survived.
- **The token alone is not enough.** Both REST (`JwtAuthGuard` → `JwtStrategy`) and the socket handshake call `validateJwtPayload`, which checks JWT validity *and* Redis session *and* user existence.

### Rate limiting

`@nestjs/throttler` protects all `/api/auth/*` routes at **20 requests/min per IP** to slow credential stuffing and bulk registration. The limit is deliberately generous so the integration test (≈9 auth calls in quick succession) does not trip it; a production deployment should tune it downward behind a reverse proxy.

## Input validation

Every boundary validates and normalizes before touching a store:

- Emails: required, trimmed, lowercased, regex-checked, ≤ 254 chars.
- Passwords: 8–128 chars.
- Room names: required, trimmed, ≤ 50 chars.
- Message/DM content: trimmed, non-empty, ≤ 2000 chars.
- Peer emails (DMs): normalized like emails; a DM with yourself and a DM to a non-existent user are rejected.

Validation lives at the service/controller boundary (`normalizeEmail`/`normalizePassword` in `AuthService`, guards in the gateway and controllers) — no DTO classes/`class-validator` are used; the manual checks are small, explicit and unit-tested.

## Transport and injection risks

- **CSRF** — the API authenticates with `Authorization: Bearer` headers (and socket `auth.token`), never cookies, so there is no cookie to be silently attached by a browser cross-origin request. CORS is permissive (`origin: true`, `credentials: true`) for the demo UI; this is safe *because* tokens are not auto-sent. A production deployment should restrict CORS origins to known domains.
- **XSS** — the demo UI inserts user content as text nodes (e.g. `document.createTextNode`, `textContent`), not `innerHTML`, so message content cannot execute scripts. There is no `eval` of user data anywhere.
- **SQL injection** — all queries go through the Prisma client (parameterized); user input never reaches raw SQL. The only raw query is the health probe's constant `SELECT 1`.
- **Secret exposure** — passwords are never logged, returned, or stored in plaintext; error responses are NestJS defaults and do not include stack traces or connection strings. `.env` and `dev.db` are gitignored.

## Authorization

- **Rooms** are public (any authenticated-or-anonymous HTTP caller can list/create them; sockets require a token to connect). This matches the current product; if rooms should be restricted, a membership check is the documented follow-up.
- **DMs are private.** `/api/dms` requires a valid JWT and returns only conversations the authenticated user participates in. Socket DM delivery is addressed to the two participants' `user:<email>` rooms — a third-party socket never receives the payload, and the gateway rejects self-DMs and unknown peers.
- **Identity is server-derived.** The gateway sets `client.data.email` from the authenticated `User`, not from client-claimed fields (a nickname was dropped in an earlier migration exactly for this reason).

## What is intentionally not implemented

- **Refresh tokens** — the single-token scheme has instant revocation; rotation is a future refinement (README Future Improvements).
- **OAuth/social login, 2FA, password reset** — out of scope for this project.
- **Session revocation for "all devices"** — possible later by deleting all `chat:session:*` keys for a user (the keys are indexed by `jti`, so this would need a per-user index).
- **TLS** — terminate HTTPS at the reverse proxy; nothing here assumes plaintext.
- **Restricted CORS / IP allow-lists** — deployment concerns, not app code.

## Operational notes

- `GET /api/health` fails closed (503) when Redis or SQLite is unreachable, which lets orchestrators restart a degraded instance.
- Out-of-process failures (Redis hiccups) are caught and logged rather than surfacing as 500s; the health endpoint is the signal.
- Secrets for Docker: set `JWT_SECRET` in the compose `environment` (or an env file); never commit real values.
