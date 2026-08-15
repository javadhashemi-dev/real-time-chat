# ADR-002: Redis for presence, revocable sessions and the history cache

Status: accepted
Date: 2026-08-15

## Context

Three pieces of state in a chat are awkward to keep in SQLite:

1. **Presence** — "which sockets are in which room, who is online". It is highly ephemeral (changes every connect/join/leave/disconnect), needs a TTL to recover from crashes, and has write-heavy churn.
2. **Revocable sessions** — validating a token must be able to answer "was this session revoked?" instantly; a session table would grow forever and need cleanup.
3. **Message history hot path** — "last 50 messages of a room" is read constantly (every join) while the archive grows unboundedly.

An in-process Map would be fastest but is lost on restart and, importantly, is per-instance — it can't be shared if the app ever runs more than one process.

## Decision

Introduce Redis 7 as a required infrastructure dependency and give it exactly three responsibilities, under a namespaced keyspace (`chat:*`):

- **Presence**: `chat:socket:<socketId>` → `{roomId, email}` with a 90s TTL, heartbeat-refreshed every 30s; plus a `chat:online` hash (email → socket count) for the global online list, updated with an atomic Lua conditional-decrement.
- **Sessions**: `chat:session:<jti>` → userId with a TTL equal to the token lifetime (see ADR-003).
- **History cache**: `chat:history:<roomId>` and `chat:dm-history:<pairKey>` as Redis lists holding the last 50 messages with a 1h TTL, written through on every insert and read through on every history request.

All access is centralized in `ChatService`/`AuthService` via a single `RedisService` (an `ioredis` client, globally provided).

## Alternatives

- **In-process memory.** Zero infrastructure, but lost on restart and not shareable across processes; presence would be wrong after any deploy. Rejected.
- **SQLite for sessions.** A `Session` table was actually tried early and removed (see the migration history): it grows unboundedly, needs a cron cleanup, and a revocation is a DB write instead of a `DEL`. Redis TTLs delete expired sessions for free.
- **A message broker/queue (e.g. Kafka/BullMQ).** Powerful, but the workload here is synchronous fan-out to rooms, not durable queue processing; adding a broker would be over-engineering (noted as a future improvement for side-effects).
- **Dedicated pub/sub presence (e.g. Socket.IO adapter rooms).** Socket.IO rooms already handle delivery; we only use Redis for the *observable state* (who is where), so delivery stays on Socket.IO (ADR-004).

## Consequences

Positive:
- Stale presence self-heals via TTLs + a boot-time sweep; no zombie users.
- Session revocation is a single `DEL`; expired sessions disappear without cleanup jobs.
- The hottest reads (last-50 history, online list) never touch SQLite.
- The keyspace is ready for horizontal scaling: a second process reads the same keys, and Socket.IO's Redis adapter can later replace the in-process broadcast (ADR-004 notes the seam).

Negative:
- Redis becomes required infrastructure; the app degrades (and the health endpoint reports `503`) when it is down.
- Room membership is derived by `SCAN` of `chat:socket:*` (O(n-sockets) per membership query) rather than per-room sorted sets. Kept deliberately simple; a `ZSET` per room is a documented future optimization if membership queries ever become hot.
- The history cache is bounded (last-50, 1h); SQLite remains authoritative for anything older.
