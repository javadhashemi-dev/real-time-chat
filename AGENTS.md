# AGENTS.md

Real-time chat app: NestJS 11 (TypeScript, strict) + Socket.IO 4 + Prisma 7 on SQLite (better-sqlite3 driver adapter) + Redis 7 (`ioredis`) for presence, revocable JWT sessions, and a message-history cache. REST routes are under `/api`; Socket.IO connects at the root path (global prefix does not apply to the gateway). The vanilla-JS UI in `public/` is served by NestJS itself via `@nestjs/serve-static`. The app needs a running Redis on `REDIS_URL` (default `redis://localhost:6379`).

## Commands (pnpm)

- `pnpm exec prisma generate` — REQUIRED after a clean checkout: the generated client lives in `src/generated/prisma/`, which is gitignored. Build, tests, and typecheck all fail without it.
- `pnpm exec prisma migrate dev` — apply/create dev migrations against `dev.db` (the `.db` file is gitignored). First migration `20260811164024_init` is already applied.
- `pnpm start:dev` — watch mode on `PORT` (default 3000). Also serves the UI from `public/`. On Windows, to launch it detached from a shell use `cmd /c pnpm start:dev` (PowerShell `Start-Process` can't execute the `.cmd` shim directly).
- `pnpm build` → `pnpm start:prod` (i.e. `node dist/main`) — compiled production run. Both prod and dev boots were verified.
- `pnpm studio` — Prisma Studio wrapper (see "WSL notes" below).
- `pnpm test:socket` — the real integration test (see below). `pnpm test` / `pnpm test:e2e` currently find no spec files and are not meaningful.
- `pnpm lint` — eslint with `--fix` (it rewrites files); type-aware rules are enabled. `pnpm format` — prettier `--write`.

## WSL notes

On WSL2 the Windows browser often can't reach `localhost:3000`; instead you must use the WSL VM's IP (e.g. `http://172.x.x.x:3000`). The boot log in `src/main.ts` detects WSL and prints the Windows-accessible URL for you, so just copy it. `pnpm studio` does the same for Prisma Studio and also passes `--browser none` (WSL has no display). Run `pnpm studio --port 5555` to pin the port; otherwise Studio picks one (often 5555/51212).

Permanent fix (Windows 11): create `C:\Users\<you>\.wslconfig` with `networkingMode=mirrored` under `[wsl2]`, then `wsl --shutdown` and restart WSL. After that `localhost` works for the app and Prisma Studio from the Windows browser. As a fallback, both tools print the WSL-IP URL to open instead.

## Running the socket smoke test

Requires a running server **and a running Redis** (e.g. `docker run --rm -p 6379:6379 redis`), then in a second shell:

```
pnpm start:dev
pnpm test:socket   # override target: URL=http://localhost:3001 pnpm test:socket
```

The test expects at least one room; `RoomsService.onModuleInit` auto-creates a "General" room when the table is empty, so a fresh DB is fine. It registers users via `POST /api/auth/register`, logs in, and connects sockets with the returned `auth.token`. It verifies: auth REST (register 201, duplicate 409, bad login 401, short password 400), REST room list, connect (`ready`), token required to connect (via `connect_error`), join → `history`, online users on join/leave/disconnect, `message:new` broadcast, message persistence via REST history, `typing` broadcast, DMs (`openDm` → `dm:history`, `sendDm` → `dm:new` with a canonical `pairKey`, `dm:typing`, DM invisible to a third party, REST `/api/dms` conversations + history, 401 without auth, unknown-peer and self-DM errors), and logout returning 204 (token is revoked server-side in Redis). Uses `socket.io-client` (devDependency).

## Architecture

- `src/auth/` — email + password auth. `AuthService` hashes passwords with Node's built-in `crypto.scrypt` (no bcrypt dependency) and issues signed JWTs (`@nestjs/jwt`) that carry a `jti`. On login/register the `jti` is stored in Redis as `chat:session:<jti>` → userId with a TTL matching the token lifetime, making sessions revocable: `validateJwtPayload` requires the session to still exist, and `POST /api/auth/logout` (reads the `Authorization: Bearer <token>` header) deletes it. `AuthModule` exports `AuthService`; `ChatModule` imports it.
- `src/chat/` — Socket.IO gateway + service. Presence (online users / socket↔room) lives in Redis (`chat:socket:<socketId>` = JSON `{ roomId, email }` with a 90s TTL, heartbeat-refreshed every 30s by `ChatService`); `getUsers` scans those keys. Global online status lives in the Redis hash `chat:online` (email → socket count), maintained on connect/disconnect by `markOnline`/`markOffline`; changes are broadcast as `users:online`. Messages persist via Prisma, and the last 50 messages per room are mirrored to `chat:history:<roomId>` (1h TTL) as a write-through/read-through cache; DMs get the same treatment at `chat:dm-history:<pairKey>` where `pairKey = sorted([emailA, emailB]).join(':')` (`ChatService.dmKey`). Room events: client sends `joinRoom`, `leaveRoom`, `sendMessage`, `typing`; server emits `ready`, `history`, `users:update`, `message:new`, `typing`, `system`, `error`. DM events: client sends `openDm`, `sendDm`, `dm:typing`; server emits `dm:history`, `dm:new`, `dm:typing`. DM delivery is socket-room based: every socket joins `user:<email>` on connect, and `dm:new` is emitted to the `user:` rooms of both participants, so a DM reaches the peer even if they haven't opened the conversation. The socket handshake requires `auth.token` (or `query.token`); the gateway validates it via `AuthService.validateJwtPayload` and sets `client.data.email` from the authenticated `User` (self-declared emails are no longer accepted). Socket typed via `Socket<..., SocketData>` so `client.data.email`/`client.data.roomId` are typed, keeping the type-aware eslint rules happy.
- `src/dms/` — REST controller (`/api/dms` GET conversations, `/api/dms/:peerEmail/messages` GET history) behind `JwtAuthGuard`; delegates to `ChatService` DM methods. Unlike the public `/api/rooms`, DMs are private and require auth.
- `src/redis/` — `@Global()` `RedisModule` exposing `RedisService` (an `ioredis` `Redis` client). `main.ts` calls `app.enableShutdownHooks()` so the client quits cleanly on shutdown.
- `src/rooms/` — REST controller (`/api/rooms` GET/POST, `/api/rooms/:roomId/messages`). `Room.name` is unique (upsert on create). Imports `ChatModule` to reach `ChatService` for history.
- `src/prisma/` — `PrismaService` extends the generated `PrismaClient` with a `PrismaBetterSqlite3` adapter. Import `PrismaClient` from `src/generated/prisma/client`, NOT `@prisma/client`.
- `public/` — `index.html` (Tailwind Play CDN) + `app.js`. Uses the socket.io client served by the server at `/socket.io/socket.io.js` (no CDN/npm bundle needed). REST calls hit `/api/...`. Login form supports register/login toggle; the token is stored in `localStorage` (`chat.token`) and sent as `{ auth: { token } }`.

## Data model (`prisma/schema.prisma`)

- `User`: `id` (cuid), `email` (unique), `passwordHash` (scrypt `scheme:salt:hash`), `createdAt`.
- `Room`: `id` (cuid), `name` (unique), `createdAt`; relation `messages`.
- `Message`: `id`, `roomId`, `email`, `content`, `createdAt`; FK → Room with `onDelete: Cascade`; index on `[roomId, createdAt]`. The author `email` is a denormalized string (no FK to User).
- `DirectMessage`: `id`, `senderEmail`, `recipientEmail`, `content`, `createdAt`; indexes on `[senderEmail, createdAt]` and `[recipientEmail, createdAt]`. Participant emails are denormalized strings (no FK to User).

Sessions are not stored in SQLite — JWT revocation lives in Redis (see `src/auth/`).

## Prisma 7 + pnpm quirks

- Schema `datasource` block has no `url`; the URL is supplied by `prisma.config.ts` from `DATABASE_URL` (`dotenv/config` loads `.env`, default `file:./dev.db`). The DB file lands at the project root; the runtime adapter resolves the same `file:./dev.db` from cwd.
- Runtime DB access requires the driver adapter; there is no plain `@prisma/client` import anywhere (the generated client itself imports `@prisma/client/runtime/client`).
- `prisma generate` output uses `moduleFormat = "cjs"`; do not change this or regenerate into a tracked path.
- pnpm 10+ blocks postinstall scripts. Build/native deps are whitelisted in `pnpm-workspace.yaml` → `onlyBuiltDependencies` (`better-sqlite3`, `@prisma/engines`, `esbuild`, `prisma`, `unrs-resolver`). After adding new native deps, run `pnpm approve-builds --all`.
- `socket.io` is a direct dependency solely so `import type { Server, Socket }` type-checks; pnpm does not hoist the transitive copy pulled in by `@nestjs/platform-socket.io`.
- `tsconfig.build.json` excludes `prisma.config.ts`. If it gets compiled, `nest build` infers the project root as source root and emits `dist/src/main.js` instead of `dist/main.js`, breaking `start:prod`.

## Prisma migration flow notes

- Generated client is plain TypeScript under `src/generated/prisma/` (gitignored); regenerate with `pnpm exec prisma generate` after schema changes.
- `prisma init` also installed its "skills" scaffolding (`.claude/`, `.windsurf/`, `.agents/`, `skills-lock.json`, and this file); leave those in place.
