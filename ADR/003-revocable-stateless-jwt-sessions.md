# ADR-003: Revocable stateless JWT sessions

Status: accepted
Date: 2026-08-15

## Context

Clients authenticate over both REST and Socket.IO. The options for "is this caller who they say they are" are:

- **Stateful server sessions** (cookie/session store): trivially revocable, but add a session table, cookie handling, CSRF surface, and cross-transport plumbing (a Socket.IO handshake would need the session cookie too).
- **Plain stateless JWT**: no server state, horizontal-scale friendly, but *impossible to revoke* — a stolen or logged-out token stays valid until expiry.
- **Revocable stateless JWT**: the token carries a unique `jti`; the server records the session in a fast store keyed by `jti`.

Chats in particular need immediate revocation: users log out and expect to be logged out, and moderators may need to cut someone off.

## Decision

Issue **HMAC-signed JWTs** that carry `sub` (userId), `email`, and a random `jti` (`crypto.randomUUID`). On login/register the `jti` is stored in Redis as `chat:session:<jti>` → userId with `EX` = token lifetime (default 7 days). Every validation (`validateJwtPayload`, used by the passport JWT strategy for REST and by the gateway for socket handshakes) requires:

1. the JWT to verify and not be expired (standard `jsonwebtoken` semantics),
2. the Redis session for `jti` to exist and equal `sub`,
3. the user row to still exist.

`logout` decodes the token and `DEL`etes the session key — the token becomes invalid immediately, not at expiry. Sessions are never stored in SQLite (a first iteration that used a `Session` table was migrated away).

## Alternatives

- **Plain JWT with no revocation.** Rejected: logout would be cosmetic and there would be no way to revoke a compromised token.
- **Full session store (DB) keyed by a random opaque token.** Rejected: it reintroduces a session table, server-side token storage, and cleanup; Redis TTLs give the same guarantee with less code.
- **Refresh token rotation.** Deferred (see README Future Improvements): the current single-token scheme is simpler and the revocation latency is already instant; rotation is a UX/security refinement for long-lived mobile/SPA sessions.

## Consequences

Positive:
- Immediate, server-side logout and user-deletion enforcement.
- No session table, no cookie/CSRF plumbing — REST uses `Authorization: Bearer`, sockets use `auth.token` or `query.token`.
- Identical authentication logic serves HTTP guards and the socket handshake.
- Session expiry is free (Redis TTL).

Negative:
- Redis becomes part of the auth path (already accepted — ADR-002); auth fails closed when Redis is down.
- Every authenticated call costs one Redis `GET` plus one user lookup. Cheap, and cacheable if it ever becomes hot.
- Tokens are single-purpose; no refresh rotation yet.

Security note: the HMAC secret must be set in production (`JWT_SECRET`); the code falls back to a dev-only value, which is acceptable only because the fallback is documented and `.env.example` calls it out.
