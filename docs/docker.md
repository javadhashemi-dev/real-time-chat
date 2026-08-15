# Docker

`docker compose up -d --build` brings up the whole stack: the app (NestJS + Socket.IO + UI) and Redis.

## Services

### `app`

- Build: multi-stage `Dockerfile`.
  - **Stage 1 (`build`)** — `node:24-slim`, installs pnpm, `pnpm install --frozen-lockfile`, `prisma generate` (the client is generated into `src/generated/prisma/`), `nest build`.
  - **Stage 2 (`runtime`)** — `node:24-slim`, production-only deps (`pnpm install --frozen-lockfile --prod`), copies the built `dist/`, `public/`, `prisma/` and `prisma.config.ts`, then `CMD` runs `prisma migrate deploy` before `node dist/main`.
- Ports: `3000:3000`.
- Volumes: `chat-data:/app/data` — the SQLite file lives here (`DATABASE_URL=file:/app/data/dev.db`) so messages survive container recreation.
- Environment: `PORT`, `DATABASE_URL`, `REDIS_URL=redis://redis:6379`, `JWT_SECRET`, `JWT_EXPIRES_IN_SECONDS`.
- Healthcheck: `node -e "fetch('http://localhost:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"` — Node 24 has a global `fetch`, so no curl/wget is needed in the slim image. The app's own `/api/health` probes Redis + SQLite.
- `depends_on`: `redis` with `condition: service_healthy` — the app boots only after Redis reports healthy.
- `restart: unless-stopped`.

### `redis`

- Image: `redis:7`.
- Volume: `redis-data:/data` (persists across restarts).
- Healthcheck: `redis-cli ping` (interval 5s, timeout 3s, retries 5).
- Port `6379` is **not** published to the host by default — it is internal to the compose network. Start it standalone with `docker run -p 6379:6379 redis` for local development outside compose.

## Why each container exists

Exactly two, and no more:
- **`redis`** — required by the app for sessions, presence and the history cache (ADR-002).
- **`app`** — the entire application (HTTP, sockets, UI, and the SQLite store). There is deliberately **no database container**: SQLite is a file on a volume, which keeps the stack minimal. If the project migrates to Postgres (ADR-001), a third service would be added.

## Dev vs. production differences

| Aspect | Dev (host) | Docker (this file) |
| ------ | ---------- | ------------------ |
| DB file | `./dev.db` in the repo | `/app/data/dev.db` on the `chat-data` volume |
| Redis | host `redis://localhost:6379` | service `redis://redis:6379` |
| Migrations | `pnpm exec prisma migrate dev` | `prisma migrate deploy` on every boot |
| Dependencies | full (dev + prod) | `--prod` only in the runtime stage |
| Watch mode | `pnpm start:dev` | no — the image runs the compiled build |

## Building and running

```bash
docker compose up -d --build   # build + start
docker compose ps              # status + health
docker compose logs -f app     # app logs
docker compose down            # stop (keeps named volumes)
docker compose down -v         # stop and delete volumes (fresh start)
```
