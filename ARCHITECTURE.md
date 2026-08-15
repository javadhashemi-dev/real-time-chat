# Architecture

This document explains how the real-time chat is wired together, and why. It is the source of truth for the component interactions; the ADRs in [`ADR/`](./ADR/) record *decisions* and their trade-offs.

## Components

```
┌────────────────────────────────────────────────────────────────┐
│  Browser UI  (public/ — vanilla JS + socket.io-client)         │
│  REST fetch("/api/...")   ·   io(/, { auth: { token } })       │
└───────────────┬────────────────────────────────┬───────────────┘
                │ REST                            │ Socket.IO
                ▼                                 ▼
┌────────────────────────────── NestJS application ──────────────────────────────┐
│  HTTP controllers            │  ChatGateway (@WebSocketGateway, cors)          │
│  ├ AuthController  /auth/*   │    handshake → JwtService.verify + validateJwt  │
│  ├ RoomsController /rooms/*  │    client.data.email = authenticated user email │
│  ├ DmsController  /dms/*     │    events: join/leave/send/typing, openDm, ...  │
│  └ HealthController /health  │                                                │
│              │                      │                                         │
│              ▼                      ▼                                         │
│         AuthService            ChatService                                     │
│         (scrypt, JWT, sessions) (messages, presence, caches, dmKey)           │
│              │                      │                                         │
└──────────────┼──────────────────────┼─────────────────────────────────────────┘
               ▼                      ▼
        ┌──────────────┐      ┌──────────────┐
        │ SQLite       │      │ Redis 7      │
        │ Prisma 7     │      │ sessions     │
        │ driver-adapter│     │ presence     │
        └──────────────┘      │ history cache│
                              └──────────────┘
```

Two important boundaries:

1. **Transport decoupling.** All business logic lives in `ChatService` (an ordinary `@Injectable`). The gateway only translates Socket.IO events into service calls and broadcasts results; the REST controllers (rooms/dms) call the same service methods. This is why history caching, presence and pair-keys are identical over both transports.
2. **Truth vs. hot state.** SQLite is the durable system of record for users, rooms, messages and DMs. Redis holds three families of *derivable or ephemeral* state that would otherwise be expensive or impossible to keep correct in memory: sessions, presence, and the last-50 history cache.

## Redis keyspace

| Key pattern | Type | Value | TTL | Purpose |
| ----------- | ---- | ----- | --- | ------- |
| `chat:session:<jti>` | string | userId | = token lifetime | Revocable JWT session |
| `chat:socket:<socketId>` | string | `{"roomId", "email"}` | 90s (heartbeat 30s) | Socket → room membership |
| `chat:online` | hash | email → socket count | — | Global online status |
| `chat:history:<roomId>` | list | last 50 messages | 1h | Room history cache |
| `chat:dm-history:<pairKey>` | list | last 50 DMs | 1h | DM history cache |

`pairKey = sorted([emailA, emailB]).join(':')` — order-independent, so both participants compute the same key (`ChatService.dmKey`).

## Authentication and session flow

```mermaid
sequenceDiagram
    participant C as Client
    participant A as AuthService
    participant R as Redis
    participant D as SQLite

    C->>A: POST /api/auth/login {email, password}
    A->>D: findUnique(user)
    A->>A: scrypt verify (timingSafeEqual)
    A->>A: sign JWT { sub, email, jti }
    A->>R: SET chat:session:<jti> userId EX <ttl>
    A-->>C: 200 { user, token }

    Note over C,R: later — any request or socket handshake
    C->>A: GET /api/dms (Authorization: Bearer)
    A->>R: GET chat:session:<jti>  (must match sub)
    A->>D: findUnique(user)        (user must still exist)
    A-->>C: 200 conversations

    C->>A: POST /api/auth/logout (Bearer token)
    A->>R: DEL chat:session:<jti>
    A-->>C: 204
```

Key points:

- **Stateless token, stateful session.** The JWT is validated with the shared secret; but *authorization* additionally requires the Redis session for the `jti` to exist and match `sub`, and the user row to exist. This is what makes `logout` immediate and `User` deletion effective.
- **Registration concurrency.** `register` pre-checks for the email, then inserts. Two concurrent registrations can both pass the check; the `UNIQUE` constraint on `User.email` is the real guard. The resulting `P2002` is translated to `409 Conflict` rather than a 500. (Room creation avoids this differently — it is an `upsert`, which is inherently idempotent.)

## Presence lifecycle

```mermaid
sequenceDiagram
    participant S as Socket
    participant G as ChatGateway
    participant Svc as ChatService
    participant R as Redis

    S->>G: connect (validated token)
    G->>G: join user:<email>
    G->>Svc: markOnline(email)
    G-->>S: ready { email }
    G-->>S: users:online { users }

    S->>G: joinRoom { roomId }
    G->>Svc: addUser(roomId, socketId, email)
    Svc->>R: SET chat:socket:<id> {roomId,email} PX 90000
    G-->>S: history { messages }
    G->>G: emit users:update / system to room:<roomId>

    loop heartbeat (ChatService, every 30s)
        Svc->>R: PEXPIRE chat:socket:* PX 90000
    end

    S->>G: disconnect
    G->>Svc: markOffline(email)   ← Lua conditional decrement
    G->>Svc: removeUser(socketId) ← returns former roomId
    G->>G: emit users:update / system to room:<roomId>
    G-->>S: users:online { users }
```

Why it is designed this way:

- **Self-healing presence.** Presence keys expire after 90 seconds and the owning process refreshes them every 30s. A crashed or dropped socket disappears automatically — no zombie users. On boot, `ChatService` clears leftover keys.
- **Room membership is derived by scanning `chat:socket:*`.** A `SCAN` (not `KEYS`) collects the sockets whose `roomId` matches; this keeps one source of truth and avoids maintaining per-room sets, at the cost of an O(n-sockets) scan per membership query — acceptable at this scale and documented in [ADR-002](./ADR/002-redis-for-presence-sessions-cache.md).
- **The online counter can't corrupt.** Each connection `HINCRBY`s its email; each disconnect runs a small Lua script that only decrements while the count is > 0 and deletes the field at 0. A duplicate/spurious decrement is a no-op, so a live user is never hidden and counts never go negative. (Two sockets for one user keep the count at 2 until both disconnect.)

## Message flow and history cache

```mermaid
sequenceDiagram
    participant S as Sender
    participant G as ChatGateway
    participant Svc as ChatService
    participant D as SQLite
    participant R as Redis
    participant P as Room peers

    S->>G: sendMessage { roomId, content }
    G->>G: validate roomId, email, content (≤2000)
    G->>Svc: createMessage(roomId, email, content)
    Svc->>D: INSERT Message
    Svc->>R: RPUSH chat:history:<roomId> + LTRIM -50 + EXPIRE 3600
    G->>P: emit message:new to room:<roomId>  (scoped — not global)
```

- **Write-through cache.** The message is persisted first, then mirrored to the bounded Redis list in the same pipeline (`RPUSH`, `LTRIM -50 -1`, `EXPIRE 1h`).
- **Read-through cache.** `getHistory` reads the last 50 from the list; on a hit it skips the database entirely. On a miss it queries SQLite (`[roomId, createdAt]` index, desc, take 50, reversed to chronological) and backfills the cache. Corrupt entries (bad JSON) are skipped. DMs use the identical mechanism under `chat:dm-history:<pairKey>`.
- **Why last-50/1h?** The cache is a hot-path optimization, not the archive. SQLite remains authoritative for everything; the bounded TTL prevents unbounded growth. Details and alternatives in [ADR-002](./ADR/002-redis-for-presence-sessions-cache.md).

## DM delivery

```mermaid
sequenceDiagram
    participant S as Sender socket
    participant G as ChatGateway
    participant Svc as ChatService
    participant Peer as Peer's user:<email> room

    S->>G: openDm { peerEmail }
    G->>Svc: getDirectMessageHistory(email, peerEmail)
    G-->>S: dm:history { pairKey, peerEmail, messages }

    S->>G: sendDm { peerEmail, content }
    G->>Svc: createDirectMessage(email, peerEmail, content)
    Svc->>R: RPUSH chat:dm-history:<pairKey> (LTRIM/EXPIRE)
    G->>G: emit dm:new to user:<email>  (sender's own sockets)
    G->>Peer: emit dm:new to user:<peerEmail>
```

- Every authenticated socket joins `user:<email>` on connect. DM delivery is therefore just a Socket.IO room emit — the peer receives `dm:new` even if they have not opened the conversation; their own listener can refresh any open DM view.
- Authorization is enforced by addressing: a DM is only ever emitted into the two `user:` rooms belonging to the participants, and the REST `/api/dms` endpoints only expose conversations where the authenticated user is a participant.

## Error handling

- **REST** uses NestJS exceptions: `BadRequestException` (validation), `UnauthorizedException` (bad credentials/expired session), `NotFoundException` (unknown room/peer), `ConflictException` (duplicate email, incl. the `P2002` race), `ServiceUnavailableException` (health degraded). Responses are standard `{ statusCode, message, error }` bodies; internal errors are not leaked.
- **Socket** validation failures and business errors are emitted to the offending client as `{ message }` on the `error` channel (e.g. empty message, unknown peer, DM to self); transport-level failures (bad token) reject the handshake with `connect_error`.
- **Out-of-process failures** (Redis down) are caught and logged, not thrown into request handlers that can't help: presence resets/heartbeats warn; the health endpoint reports the degraded state with a `503`.

## Concurrency review

| Operation | Risk | Mitigation |
| --------- | ---- | ---------- |
| Register | Two concurrent signups for one email | DB `UNIQUE` on `User.email`; `P2002` → `409` |
| Create room | Two clients create the same name | `upsert` (idempotent by unique `name`) |
| Online counter | Double disconnect / connect-without-disconnect | Atomic Lua conditional decrement |
| History cache | Readers during writes | Redis list ops are atomic; bounded last-50 |
| Presence | Stale sockets after crash | TTL + heartbeat; startup sweep |

SQLite writes are single, short `INSERT`s — the driver adapter serializes access to the local file, so no transaction or lock is needed for these workloads. A heavier write path (e.g. Postgres with concurrent writers) would revisit this — see [ADR-001](./ADR/001-sqlite-with-prisma-driver-adapter.md).

## Scalability and failure modes (honest limits)

- **Single process, single SQLite file.** Presence heartbeats track sockets owned by this process; room scans read shared Redis keys. Scaling out requires the socket-adapter design noted in the README's Future Improvements.
- **Redis is required infra.** Without it, presence/sessions/cache degrade; the app refuses nothing at startup (RedisService logs the failure) but the health endpoint surfaces it.
- **SQLite is single-writer.** Fine for the chat workload; documented as a deliberate choice.
