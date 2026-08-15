# ADR-001: SQLite via the Prisma driver adapter

Status: accepted
Date: 2026-08-15

## Context

The chat needs a durable system of record for users, rooms, messages and DMs. The obvious "production" choice is PostgreSQL, but this project also wants to be runnable with `docker compose up` or even a bare `pnpm install` — a single SQLite file needs no server, no credentials and no provisioning, which keeps the barrier to running the repo near zero.

Prisma ORM 7 requires a driver adapter at runtime; the generated client no longer talks to the database directly. The adapter choice is therefore explicit and swappable.

## Decision

Use **SQLite** through `@prisma/adapter-better-sqlite3` with Prisma 7. `PrismaService` builds the generated client with the adapter; the connection URL comes from `DATABASE_URL` (`file:./dev.db` by default). The schema is written portably (no SQLite-specific types) so the only changes needed to move to another database are the datasource provider, a new adapter, and migrations.

## Alternatives

- **PostgreSQL from the start.** More "production-realistic", better concurrent-write story, and every host offers a free tier. Rejected for the initial scope: it adds a required service to the local/dev and Docker setups, and the workload (append-only chat messages, modest concurrency) does not stress SQLite.
- **MongoDB.** Documents would fit messages well, but the relational shape (rooms ↔ messages, unique emails) and the app's query patterns map cleanly to SQL, and MongoDB has no Prisma 7 upgrade path.

## Consequences

Positive:
- Zero-infrastructure local development; the DB is a file you can delete and recreate.
- The driver-adapter setup is the *modern* Prisma 7 pattern, so the repo demonstrates current best practice rather than the legacy engine.
- Docker is lighter (no DB container needed for the app's own store).

Negative:
- Single-writer; concurrent `INSERT` bursts serialize on the file.
- SQLite does not scale horizontally; a real multi-instance deployment should migrate to Postgres.
- Production monitoring (replication, backups) is weaker than for a server DB.

Mitigation: the message-history hot path is served from Redis (see ADR-002), so SQLite handles mostly appends and occasional cold reads; the write per message is a single short `INSERT` that the adapter serializes — no transaction or lock is required at this workload.
