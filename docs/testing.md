# Testing

Two complementary layers. The unit suite runs with no infrastructure; the integration suite needs a running server and Redis.

## Unit tests (Jest) — `pnpm test`

38 tests across two specs. No database, no Redis, no network: services are constructed directly with mocked Prisma and a shared in-memory fake (`src/testing/fake-redis.ts`).

### `src/auth/auth.service.spec.ts`
- `normalizeEmail` / `normalizePassword` — trimming, lowercasing, format, length limits, non-string input.
- `hashPassword` / `verifyPassword` — round-trip, wrong password, tampered hash, non-scrypt scheme.
- `register` — success (hashed password + stored session + token), duplicate email → `409`, **`P2002` race → `409`**, unexpected DB errors rethrown.
- `login` / `logout` — session recorded / session key deleted; no-op without a `jti`.
- `validateJwtPayload` — missing `jti`, missing session, mismatched session, deleted user, happy path.

### `src/chat/chat.service.spec.ts`
- `dmKey` — order-independent canonical pairing.
- `createMessage` / `getHistory` — write-through push to the Redis list; cache hit (no DB call); cache miss (DB fallback + backfill); corrupt cache entries skipped.
- DM history — cache read, cache miss, conversation grouping + recency sorting.
- Online presence — per-email counting, last-socket-offline removal, **spurious decrement is a no-op and never goes negative** (exercises the Lua path via `FakeRedis.eval`).
- Room presence — `addUser`/`getUsers`/`leaveRoom`/`removeUser`.

### Notes on the setup
- `jest` config lives in `package.json` (`rootDir: src`, `testRegex: .*\.spec\.ts$`); specs are excluded from the production build via `tsconfig.build.json` (`src/testing` and `**/*spec.ts`).
- Specs mock `../generated/prisma/client` so the Prisma-7 generated TS source is never loaded by the test runtime.
- `FakeRedis` implements exactly the ioredis surface the app uses — including the `markOffline` Lua script — so service behavior (not the library) is what's under test.
- Coverage: `pnpm test:cov` (outputs to `coverage/`, gitignored).

## Integration test (real server) — `pnpm test:socket`

`test/socket-smoke.mjs` drives the app end-to-end over HTTP + Socket.IO against a **running server and a running Redis**. It uses `socket.io-client` (devDependency) and Node's global `fetch`.

### Run it

```bash
# shell 1 — server
pnpm start:dev

# shell 2 — test (override target with URL=...)
pnpm test:socket
```

Coverage of the test:
- Auth REST: register `201`, duplicate `409`, bad login `401`, short password `400`.
- REST rooms list; room creation broadcasts `room:new`.
- Connect → `ready`; connect without token / with invalid token rejected (`connect_error`).
- `joinRoom` → `history`; `users:update` on join/leave/disconnect; `system` notices.
- `sendMessage` → `message:new` received by peers with persisted content; message present in REST history (SQLite + cache).
- `typing` broadcast.
- DM flow: `openDm` → `dm:history` + canonical `pairKey`; `sendDm` → `dm:new` delivered to the recipient with the same `pairKey`; a third party sees nothing via `/api/dms`; REST conversations + history persist; reopened `openDm` returns persisted history; `dm:typing`; errors for unknown peer and self-DM; `/api/dms` requires auth.
- `logout` returns `204` and revokes the token server-side (the session key is gone from Redis).

The test exits non-zero on any failed check.

## What is deliberately not covered

- **Full e2e suite (`pnpm test:e2e`)** — the Jest e2e harness exists but has no specs; the live-server smoke test is the integration layer. A supertest-based e2e suite is listed in the README's Future Improvements for CI-friendly coverage.
- **Frontend logic** — the demo UI is manual-testing surface, not shipped product.
