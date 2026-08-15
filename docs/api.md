# API reference

Base URL: `http://localhost:3000`. REST routes are under the global prefix `/api`. Socket.IO connects at the root path (the global prefix does not apply to the gateway).

All REST responses are JSON. Error responses follow NestJS's default shape: `{ "statusCode": 400, "message": "...", "error": "Bad Request" }`.

## Authentication

### POST `/api/auth/register`

Create an account and receive an access token.

Request body:

```json
{ "email": "alice@example.com", "password": "supersecret123" }
```

Validation:
- `email` — required, trimmed, lowercased, must match `^[^\s@]+@[^\s@]+\.[^\s@]+$`, max 254 chars.
- `password` — required, 8–128 chars.

Responses:
- `201` — `{ "user": { "id", "email", "createdAt" }, "token": "<jwt>" }`
- `400` — validation error
- `409` — email already registered (also raised for a concurrent duplicate via the DB `UNIQUE` constraint, `P2002`)

### POST `/api/auth/login`

Authenticate and receive an access token.

Request body: same shape as `register`.

Responses:
- `200` — `{ "user": { "id", "email", "createdAt" }, "token": "<jwt>" }`
- `401` — invalid email or password

### POST `/api/auth/logout`

Revoke the presented token server-side. Reads `Authorization: Bearer <token>`, deletes the Redis session for the token's `jti`.

Responses:
- `204` — always (revocation is best-effort; unknown tokens are ignored)

### GET `/api/auth/profile`

Returns the authenticated user.

- Auth: `Authorization: Bearer <jwt>`
- `200` — `{ "id", "email", "createdAt" }`
- `401` — missing/invalid/expired/revoked token

## Rooms

### GET `/api/rooms`

Public. Lists all rooms ordered by creation time. `RoomsService` auto-creates a `General` room on first boot.

- `200` — `[{ "id", "name", "createdAt" }, ...]`

### POST `/api/rooms`

Public. Creates a room, or returns the existing one if the name already exists (upsert on the unique `name`). Broadcasts `room:new` to all connected sockets.

Request body: `{ "name": "Dev" }` — required, trimmed, ≤ 50 chars.

Responses:
- `201` — `{ "id", "name", "createdAt" }`
- `400` — missing/empty/too-long name

### GET `/api/rooms/:roomId/messages`

Public. Returns the last 50 messages of a room, chronological. Served from the Redis history cache when warm.

- `200` — `[{ "id", "roomId", "email", "content", "createdAt" }, ...]`
- `404` — unknown room

## Direct messages (private, JWT required)

### GET `/api/dms`

Lists the authenticated user's DM conversations, each with the peer and the most recent message, sorted by recency. Only conversations the user participates in are returned.

- `200` — `[{ "peerEmail", "lastMessage": { "id", "senderEmail", "recipientEmail", "content", "createdAt" } }, ...]`
- `401` — no/invalid token

### GET `/api/dms/:peerEmail/messages`

Returns the DM history with a peer (last 50, chronological). The peer email is trimmed/lowercased.

- `200` — `[{ "id", "senderEmail", "recipientEmail", "content", "createdAt" }, ...]`
- `400` — DM with yourself
- `401` — no/invalid token
- `404` — peer not found

## Health

### GET `/api/health`

Liveness probe. Runs in parallel: Redis `PING` and SQLite `SELECT 1`.

- `200` — `{ "status": "ok", "uptime": <seconds>, "timestamp": "<iso>", "checks": { "redis": "ok", "database": "ok" } }`
- `503` — `{ "status": "degraded", "checks": { "redis": "ok" | "error", "database": "ok" | "error" }, ... }`

## Socket protocol

Connect with a token (required; otherwise the handshake fails with `connect_error`):

```js
const socket = io(URL, { auth: { token } });        // or ?token=
socket.on('ready', ({ email }) => { /* authenticated */ });
```

### Client → server

| Event | Payload | Notes |
| ----- | ------- | ----- |
| `joinRoom` | `{ roomId }` | Leaves any previous room first; emits `history`, `users:update`, `system` |
| `leaveRoom` | — | Leaves the current room; emits `users:update`, `system` |
| `sendMessage` | `{ roomId, content }` | Content trimmed, 1–2000 chars; sender must have joined |
| `typing` | `{ roomId, isTyping }` | Broadcast to the room, excluding the sender |
| `openDm` | `{ peerEmail }` | Emits `dm:history`; errors on self/unknown peer |
| `sendDm` | `{ peerEmail, content }` | Content trimmed, 1–2000 chars |
| `dm:typing` | `{ peerEmail, isTyping }` | Sent to the peer only |

### Server → client

| Event | Payload | Notes |
| ----- | ------- | ----- |
| `ready` | `{ email }` | Sent once after a successful authenticated connect |
| `history` | `{ roomId, messages }` | Sent in response to `joinRoom` |
| `users:update` | `{ roomId, users }` | Room membership changes (join/leave/disconnect) |
| `message:new` | `{ id, roomId, email, content, createdAt }` | Scoped to `room:<roomId>` only |
| `typing` | `{ roomId, email, isTyping }` | Room typing indicator (excludes sender) |
| `system` | `{ roomId, content }` | Join/leave notices |
| `error` | `{ message }` | Per-client validation/business errors |
| `users:online` | `{ users }` | Global online list on connect/disconnect |
| `room:new` | `{ id, name, createdAt }` | A room was created via REST |
| `dm:history` | `{ pairKey, peerEmail, messages }` | In response to `openDm` |
| `dm:new` | `{ pairKey, message }` | Delivered to `user:<email>` rooms of both participants |
| `dm:typing` | `{ pairKey, email, isTyping }` | Sent to the peer only |

`pairKey` is the canonical order-independent conversation key: `sorted([emailA, emailB]).join(':')`.
