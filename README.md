# Real-time Chat

A production-oriented real-time chat application: authenticated **rooms and direct messages** over Socket.IO, backed by **NestJS 11**, **Prisma 7 on SQLite** (driver-adapter), and **Redis 7** for live presence, revocable sessions, and message-history caching. A vanilla-JS UI is served by the same NestJS process so the whole system runs with `docker compose up`.

## 1. Overview

**What it does.** Users register with an email and password, then connect a Socket.IO client. They can join named chat rooms, broadcast messages in real time, see who else is online, and exchange private direct messages (DMs) with any registered user. Message history survives restarts; presence, session revocation, and the hot-path history reads live in Redis.

**Problem it solves.** Building real-time presence and delivery correctly is deceptively hard: you need authenticated sockets, consistent online/offline state, scoped broadcasts, durable history, and a way to invalidate logged-in clients without a session database. This project shows a working, non-toy implementation of each.

**Who would use it.** A developer who wants a reference implementation of a real-time system — or the foundation of a small production chat: teams, support widgets, or any socket-heavy feature (collaboration, notifications, live dashboards).

**Main architectural idea.** *Redis as the coordination layer for a horizontally-friendly Node process.* Sockets are authenticated with short-lived JWTs carrying a `jti`; the matching session lives in Redis so logout and expiry are enforced in one lookup. Presence is stored as short-TTL Redis keys (heartbeat-refreshed) so stale sockets self-expire. Message history is written through to a bounded Redis list (last 50, 1h TTL) so the hot read path never touches SQLite. Socket.IO rooms give O(1) scoped delivery for both room broadcasts and per-user DM fan-out.

**Why it is technically interesting.** It demonstrates a deliberate, documented split between **durable truth** (SQLite) and **ephemeral hot state** (Redis), a **revocable-stateless-session** scheme that avoids a session table, an **atomic Lua-based presence counter**, and Socket.IO rooms used as a user-addressing bus — decisions that are easy to get wrong.

## 2. Architecture

```mermaid
flowchart LR
    Browser[Browser UI<br/>public/ + socket.io-client] -->|REST /api/*| API[NestJS HTTP + Auth guards]
    Browser -->|Socket.IO handshake + events| GW[ChatGateway<br/>Socket.IO]

    API --> Auth[AuthModule<br/>JWT / scrypt / throttler]
    API --> Rooms[RoomsModule<br/>REST rooms]
    API --> Dms[DmsModule<br/>REST DMs]
    API --> Health[HealthModule<br/>/api/health]

    GW --> ChatSvc[ChatService]
    ChatSvc --> Prisma[(SQLite<br/>via Prisma driver adapter)]
    Rooms --> Prisma
    Dms --> ChatSvc

    Auth --> Redis[(Redis 7)]
    ChatSvc --> Redis
    Redis --> Sessions[chat:session:*<br/>revocable JWT sessions]
    Redis --> Presence[chat:socket:*, chat:online<br/>presence + heartbeat]
    Redis --> History[chat:history:*, chat:dm-history:*<br/>last-50 cache]
```

Two transports share one NestJS app: REST under `/api` for everything non-real-time, and Socket.IO at the root path for real-time events. Both are authenticated against the same JWT + Redis session lookup. See [ARCHITECTURE.md](./ARCHITECTURE.md) for detailed flows (auth, presence lifecycle, history cache, DM delivery).

## 3. Features

### Authentication & sessions
- Email + password registration/login with **scrypt** password hashing (Node `crypto`, `timingSafeEqual` comparison)
- Stateless JWTs (HMAC) carrying a `jti`; the session is a Redis key (`chat:session:<jti>` → userId) with a TTL equal to the token lifetime
- **Revocable sessions**: `POST /api/auth/logout` deletes the Redis key, instantly invalidating the token server-side
- Rate limiting (20 req/min per IP) on all `/api/auth/*` routes

### Rooms & real-time messaging
- Join/leave named rooms with real-time broadcast, `users:update` presence and `system` join/leave notices
- Typing indicators (throttled on the client)
- Message persistence (Prisma/SQLite) + **write-through/read-through** history cache (last 50 per room, 1h TTL)
- Room creation is idempotent (upsert) and broadcast live via `room:new`

### Presence
- Online user list (`users:online`) and per-room members, stored in Redis with 90s TTL, heartbeat-refreshed every 30s — stale sockets self-expire
- Atomic online-counter updates via a Lua script (never negative, no corrupted counts)

### Direct messages
- Private 1:1 messaging with a canonical order-independent `pairKey`; delivery via per-user Socket.IO rooms so the peer receives DMs even without an open conversation
- DM history with the same write-through cache; private REST endpoints (`/api/dms`) behind a JWT guard

### Infrastructure
- `GET /api/health` liveness probe (Redis `PING` + DB `SELECT 1`, 503 when degraded)
- Multi-stage Dockerfile + `docker compose` with healthchecks and persisted volumes
- Vanilla-JS UI (login/register, rooms, DMs) served by NestJS for manual testing

## 4. Tech stack

| Technology | Purpose |
| ---------- | ------- |
| NestJS 11 | Backend framework (HTTP controllers, guards, Socket.IO gateway) |
| Socket.IO 4 | Real-time transport; rooms for scoped room + per-user delivery |
| Prisma 7 | ORM with driver adapter (`@prisma/adapter-better-sqlite3`) |
| SQLite | Primary database (durable messages/users/rooms) |
| Redis 7 | Presence, revocable sessions, message-history cache (via `ioredis`) |
| JWT (`@nestjs/jwt`, passport-jwt) | Authentication; revocable via `jti` sessions |
| `@nestjs/throttler` | Rate limiting on auth routes |
| Vanilla JS + Tailwind CDN | Demo UI served by NestJS |

## 5. Project structure

```text
src/
├── auth/      # register/login/logout/profile, scrypt hashing, JWT + Redis sessions, throttling
├── chat/      # Socket.IO gateway + service: rooms, presence, history cache, DMs, typing
├── dms/       # private REST endpoints for DM conversations/history (JWT-guarded)
├── rooms/     # public REST endpoints for rooms and room message history
├── health/    # /api/health liveness probe
├── prisma/    # PrismaService (driver adapter, global)
├── redis/     # RedisService (ioredis client, global)
├── testing/   # shared test doubles (FakeRedis) — excluded from the build
└── main.ts    # bootstrap: CORS, global prefix, shutdown hooks
prisma/        # schema + migrations
public/        # demo UI
test/          # socket integration smoke test
ADR/           # architecture decision records
docs/          # API, testing and Docker references
```

The modules are separated by domain (**auth**, **chat**, **rooms**, **dms**) rather than by layer; the gateway/service split keeps transport (Socket.IO) decoupled from business logic (`ChatService`), so the same history/cache/presence code serves both REST (rooms/dms controllers) and sockets.

## 6. Database schema

```mermaid
erDiagram
    ROOM ||--o{ MESSAGE : contains
    USER ||--o{ DIRECT_MESSAGE : sends
    USER ||--o{ DIRECT_MESSAGE : receives

    ROOM {
        string id PK
        string name UK
    }
    MESSAGE {
        string id PK
        string roomId FK
        string email
        string content
    }
    USER {
        string id PK
        string email UK
        string passwordHash
    }
    DIRECT_MESSAGE {
        string id PK
        string senderEmail
        string recipientEmail
        string content
    }
```

Important decisions:

- **`User.email` is unique** — it is both the login handle and the socket/delivery address. Enforcing it at the DB level (not just the app) makes registration safe under concurrency (see the race handling below).
- **`Message.email` and DM participant emails are denormalized strings** (no FK to `User`) — deliberate: deleting a user must not cascade-delete chat history, and the messages table is append-only. The trade-off (a user can be referenced after deletion) is acceptable for a chat log.
- **`Message.roomId` FK has `onDelete: Cascade`** so deleting a room cleans up its history; indexed on `[roomId, createdAt]` for the "latest 50 per room" query.
- **DM lookups are indexed on `[senderEmail, createdAt]` and `[recipientEmail, createdAt]`** to serve both "my conversations" and per-peer history scans.
- **Sessions are *not* in the database.** They live in Redis (`chat:session:<jti>`) so revocation is a single delete and there is no session table to grow or clean. A migration that once created a `Session` table was later removed — the current schema has no session table.

## 7. API

REST lives under `/api`; real-time events use Socket.IO at the root path. Full request/response and socket-protocol reference: [`docs/api.md`](./docs/api.md).

| Method | Endpoint                    | Description                        | Auth |
| ------ | --------------------------- | ---------------------------------- | ---- |
| POST   | `/api/auth/register`        | Create account → `{user, token}`   | No   |
| POST   | `/api/auth/login`           | Authenticate → `{user, token}`     | No   |
| POST   | `/api/auth/logout`          | Revoke the presented token (204)   | Bearer |
| GET    | `/api/auth/profile`         | Current user                       | JWT  |
| GET    | `/api/rooms`                | List rooms (auto-seeds "General")  | No   |
| POST   | `/api/rooms` `{name}`       | Create/upsert a room (201)         | No   |
| GET    | `/api/rooms/:roomId/messages` | Last 50 room messages            | No   |
| GET    | `/api/dms`                  | DM conversation list               | JWT  |
| GET    | `/api/dms/:peerEmail/messages` | DM history with a peer           | JWT  |
| GET    | `/api/health`               | Liveness probe (200/503)           | No   |

Socket protocol (client → server): `joinRoom`, `leaveRoom`, `sendMessage`, `typing`, `openDm`, `sendDm`, `dm:typing`.
Socket protocol (server → client): `ready`, `history`, `users:update`, `message:new`, `typing`, `system`, `error`, `users:online`, `room:new`, `dm:history`, `dm:new`, `dm:typing`.

Key endpoint details:

**`POST /api/auth/register`** — `{email, password}`. Validates email (trimmed, lowercased, ≤254, format-checked) and password (8–128). Returns `201` with `{user, token}`. Duplicate email → `409`. Concurrent duplicate registration is converted to `409` via the DB unique constraint (`P2002`), not a check-then-insert race. Note the username field is `email`, not `nickname`.

**`POST /api/auth/login`** — same body; `401` on bad credentials, `200` + `{user, token}` on success. Passport-local.

**`POST /api/auth/logout`** — reads `Authorization: Bearer <token>`, deletes the matching `chat:session:<jti>` key in Redis, returns `204`. The token is dead immediately (even though it is not yet cryptographically expired).

**Socket connection** — the handshake must present a valid token: `io(url, { auth: { token } })` or `?token=`. The gateway verifies the JWT *and* that its session still exists in Redis and the user still exists; otherwise the connection is rejected with `connect_error`.

Error handling is consistent: REST returns standard NestJS status codes (`400`, `401`, `404`, `409`, `503`) with predictable JSON bodies and never leaks stack traces or secrets; socket errors are emitted as `{message}` on the `error` channel.

## 8. How to run

Requirements: Node 20+ (Node 24 recommended), pnpm 10+, and a running Redis. Docker users can skip most of this.

1. **Install** — `pnpm install`
2. **Generate the Prisma client** — `pnpm exec prisma generate` (required after a clean checkout)
3. **Migrate the database** — `pnpm exec prisma migrate dev` (creates `dev.db`)
4. **Redis** — `docker run --rm -p 6379:6379 redis` (or `docker compose up -d redis`)
5. **Start** — `pnpm start:dev`, then open http://localhost:3000

Environment variables (see `.env.example`): `DATABASE_URL` (default `file:./dev.db`), `PORT` (default `3000`), `REDIS_URL` (default `redis://localhost:6379`), `JWT_SECRET` (production must override), `JWT_EXPIRES_IN_SECONDS` (default `604800`).

Production build:

```bash
pnpm build
NODE_ENV=production JWT_SECRET="$(openssl rand -hex 32)" pnpm start:prod
```

Or run everything with Docker:

```bash
docker compose up -d --build   # app on :3000 + redis; migrations run on boot
```

### WSL note
If you run under WSL2, the Windows browser often cannot reach `localhost:3000`; the server prints a WSL-IP URL you can use, or configure `networkingMode=mirrored` in `~/.wslconfig`.

## 9. Testing

Two layers, deliberately scoped:

- **Unit tests (Jest, no infra required)** — `pnpm test`. 38 tests covering auth business logic (email/password normalization, scrypt hashing + timing-safe verify, register/login/logout, JWT session validation, the `P2002` race → `409`) and chat logic (pair-key canonicalization, history cache hit/miss/corruption, presence counting and the atomic offline decrement, room presence). Services are exercised with mocked Prisma and a shared in-memory `FakeRedis` (`src/testing/fake-redis.ts`). Coverage: `pnpm test:cov`.
- **Integration test (real server + real Redis + real DB)** — `pnpm test:socket`. With the server and Redis running, in a second shell: `pnpm test:socket` (override target: `URL=http://localhost:3001 pnpm test:socket`). It drives the app end-to-end over HTTP and Socket.IO: registration/login/logout, REST rooms, connect/auth rejection, join → history, online users on join/leave/disconnect, `message:new` broadcast + persistence, typing, and the full DM flow (open/history/send/delivery to peer, third-party invisibility, REST conversations/history, self/unknown-peer errors, logout revocation).

Test commands: `pnpm test`, `pnpm test:cov`, `pnpm test:socket`. Details in [`docs/testing.md`](./docs/testing.md).

## 10. Security

- **Password storage** — scrypt (64-byte key, 16-byte random salt) formatted `scheme:salt:hash`, compared with `timingSafeEqual`. No plaintext is stored or logged.
- **Token design** — HMAC JWTs with a `jti`; the session record lives in Redis with a TTL equal to the token lifetime, so logout and expiry are enforced server-side in one lookup, and deleted users cannot reconnect.
- **Rate limiting** — `@nestjs/throttler` on `/api/auth/*` (20 req/min per IP) to slow credential stuffing.
- **Input validation** — every boundary validates and normalizes: email (format/length), password (length), room name (≤50), message content (≤2000, trimmed, non-empty).
- **CSRF/XSS** — the API uses Bearer tokens (not cookies), so there is no cookie-based CSRF surface; CORS is `origin: true` + `credentials: true` because tokens are never auto-attached to cross-origin requests. The demo UI renders messages as text nodes, not `innerHTML` with user content.
- **DMs are private** — `/api/dms` requires a valid JWT and only returns conversations the authenticated user participates in; delivery is via per-user Socket.IO rooms.
- **Secrets** — `.env` is gitignored; `.env.example` documents the variables with safe placeholders. Production must set `JWT_SECRET` (the codebase falls back to a dev-only value).

A security-focused discussion (including what is intentionally *not* implemented) lives in [`docs/security.md`](./docs/security.md) and the ADRs.

## 11. Docker

`docker compose up -d --build` runs the app + Redis:

- **`app`** — multi-stage build (compile in `node:24-slim` with pnpm, then a slim runtime image), runs `prisma migrate deploy` on boot, then `node dist/main`. Port `3000`. Volume `chat-data` → `/app/data` (SQLite survives restarts). Healthcheck hits `/api/health`. `depends_on: redis (healthy)`.
- **`redis`** — `redis:7` with `redis-cli ping` healthcheck and a `redis-data` volume.

`DATABASE_URL=file:/app/data/dev.db` keeps the DB inside the volume. Full rationale and the dev-vs-prod differences in [`docs/docker.md`](./docs/docker.md).

## 12. Future improvements

- **PostgreSQL instead of SQLite** — swap the driver adapter (`@prisma/adapter-pg`) and `DATABASE_URL`; enables real concurrent writes and the free Postgres tiers many hosts offer. See [ADR-001](./ADR/001-sqlite-with-prisma-driver-adapter.md).
- **Horizontal scaling of socket nodes** — multiple gateway instances with `@socket.io/redis-adapter` (pub/sub fan-out) and a Redis presence design that does not rely on in-process socket sets.
- **Refresh tokens** — short-lived access tokens plus rotating refresh tokens for a better trade-off between revocation latency and client ergonomics.
- **CI/CD** — GitHub Actions: lint, unit tests, build, then a compose-based smoke test.
- **Observability** — structured logging with request/socket correlation IDs, and basic request metrics.
- **Full e2e suite** — a supertest/Jest e2e harness in addition to the live-server smoke test, so `pnpm test:e2e` is meaningful in CI without a manually started server.
- **Message search / pagination** — tokenized search over history and cursor-based pagination beyond the last-50 window.
- **Message broker for side-effects** (e.g. email/webhook notifications on DMs) using BullMQ on the existing Redis.

---

Documentation roadmap: [ARCHITECTURE.md](./ARCHITECTURE.md) · [ADR/](./ADR) · [docs/api.md](./docs/api.md) · [docs/testing.md](./docs/testing.md) · [docs/docker.md](./docs/docker.md) · [docs/security.md](./docs/security.md)
